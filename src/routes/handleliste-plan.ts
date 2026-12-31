/**
 * Shopping planner, slice S4: /handleliste for a whole list. Paste it, get at
 * most three plans (the same engine as lokal_plan_shopping), pick one, and go
 * on to the page's own summary and submit. Choosing a producer per item is
 * still there, under the plans.
 *
 * Only with SHOPPING_PLANNER_ENABLED on, and not for ?produsent= (one farm's
 * own products). Off, handleliste-page.ts writes the page and its script as
 * before, to the letter: this file only holds what is put in their place.
 *
 * Every text from the list or a producer is set as textContent, as in the rest
 * of the page. The list and the place are sent in a POST body, never in an
 * address. A link with a list has it after «#» (shoppingListUrl); it is read
 * and taken out of the address at once.
 */
import { localizedPath, type Lang } from "../i18n/t";
import { PLAN_ITEMS_MAX, shoppingPlannerEnabled } from "../services/shopping-planner";
import { SLIK_RANGERER_VI_PATH } from "../services/produsentloftet";
import { SHOPPING_TEXT_MAX_LENGTH } from "../utils/shopping-list-lines";

export { shoppingPlannerEnabled };

/** Page copy that is another with the planner on. `lede` is without the payment line when prepayment is on. */
export function planPageCopy(lang: Lang, payments: boolean): Record<string, string> {
  return lang === "en"
    ? {
      title: "Shopping list — find the farms that have your items | Rett fra Bonden",
      description: "Paste your shopping list and get a plan: the farms nearby that list the items, and how long the drive is.",
      lede: `Paste your shopping list and tell us where you are. You get suggestions for which farms list the items, and how long the drive will be.${payments ? "" : " No payment happens here."}`,
      step1: "1. Shopping list and place",
      find: "Make a shopping plan",
      step2: "2. Choose a plan",
    }
    : {
      title: "Handleliste — finn gårdene som har varene dine | Rett fra Bonden",
      description: "Lim inn handlelisten og få en handleplan: gårdene i nærheten som har varene oppført, og hvor lang kjøreturen blir.",
      lede: `Lim inn handlelisten din og skriv hvor du er. Du får forslag til hvilke gårder som har varene oppført, og hvor lang kjøreturen blir.${payments ? "" : " Ingen betaling skjer her."}`,
      step1: "1. Handleliste og sted",
      find: "Lag handleplan",
      step2: "2. Velg handleplan",
    };
}

const PLAN_COPY: Record<"no" | "en", Record<string, string>> = {
  no: {
    list_label: "Handleliste, én vare per linje",
    list_ph: "2 kg poteter\n12 egg\nsmør\nhonning",
    list_hint: `Inntil ${PLAN_ITEMS_MAX} varer. Du kan lime inn en liste fra notatene dine eller fra en KI-assistent.`,
    drive_label: "Hvor langt vil du kjøre, tur–retur?",
    d_auto: "Inntil 1 time (anbefalt)",
    d_30: "Inntil 30 minutter",
    d_90: "Inntil 1 ½ time",
    d_120: "Inntil 2 timer",
    d_delivery: "Jeg vil ha varene levert eller sendt",
    planning: "Lager handleplan …",
    recommended: "Anbefalt",
    fewest_stops: "Færrest stopp",
    most_items: "Flest varer",
    covered: "{n} av {total} varer",
    stop_one: "1 stopp",
    stops: "{n} stopp",
    drive: "{n} min kjøring tur–retur",
    drive_about: "omtrent {n} min kjøring tur–retur",
    drive_unknown: "Kjøretiden er ikke kjent akkurat nå.",
    same_area: "I samme område som du oppga. Vi kjenner ikke nøyaktig adresse, så kjøretiden er ikke beregnet.",
    about_note: "Minst ett stopp er bare kjent på stedsnivå, så kjøretiden er omtrentlig.",
    ask: "Spør om: ",
    ask_line: "{item} (oppført som «{product}»)",
    missing: "Ikke med: ",
    pick: "Velg denne planen",
    listed_note: "Varene er oppført hos produsenten, ikke bekreftet på lager. Ring før du kjører.",
    delivery_note: "Produsentene skriver selv at de leverer eller sender. Avtal pris og levering med dem.",
    extended: "Det er langt mellom gårdene her, så planen går opp til {n} minutter.",
    rest_h: "Ikke med i den anbefalte planen",
    not_listed: "ingen produsent i nærheten har den oppført.",
    ask_producer: "{producer} er oppført med «{product}». Spør om det er det du trenger.",
    outside_plan: "{producer} har «{product}» oppført, men det passet ikke inn i turen.",
    no_plan: "Vi fant ingen gårder med disse varene innenfor turen. Prøv en lengre tur, eller velg produsent per vare.",
    dropped: "Listen var for lang. Disse er ikke med: {items}",
    how: "Slik lager vi planen",
    own_h: "Vil du heller velge selv?",
    own_p: "Se opptil fem produsenter for hver vare, sortert på avstand.",
    own_btn: "Velg produsent per vare",
    you_wrote: "Du skrev «{amount}». Sjekk antallet.",
  },
  en: {
    list_label: "Shopping list, one item per line",
    list_ph: "2 kg potatoes\n12 eggs\nbutter\nhoney",
    list_hint: `Up to ${PLAN_ITEMS_MAX} items. You can paste a list from your notes or from an AI assistant.`,
    drive_label: "How far will you drive, round trip?",
    d_auto: "Up to 1 hour (recommended)",
    d_30: "Up to 30 minutes",
    d_90: "Up to 1 ½ hours",
    d_120: "Up to 2 hours",
    d_delivery: "I want the items delivered or sent",
    planning: "Making the plan …",
    recommended: "Recommended",
    fewest_stops: "Fewest stops",
    most_items: "Most items",
    covered: "{n} of {total} items",
    stop_one: "1 stop",
    stops: "{n} stops",
    drive: "{n} min driving, round trip",
    drive_about: "about {n} min driving, round trip",
    drive_unknown: "The driving time is not known right now.",
    same_area: "In the same area as you entered. We do not know the exact address, so there is no driving time.",
    about_note: "At least one stop is only known by its town, so the driving time is approximate.",
    ask: "Ask about: ",
    ask_line: "{item} (listed as “{product}”)",
    missing: "Not included: ",
    pick: "Choose this plan",
    listed_note: "The items are listed by the producer, not confirmed in stock. Call before you drive.",
    delivery_note: "The producers say themselves that they deliver or send. Agree price and delivery with them.",
    extended: "The farms are far apart here, so the plan goes up to {n} minutes.",
    rest_h: "Not in the recommended plan",
    not_listed: "no producer nearby lists it.",
    ask_producer: "{producer} is listed with “{product}”. Ask if it is what you need.",
    outside_plan: "{producer} lists “{product}”, but it did not fit the trip.",
    no_plan: "We found no farms with these items within the trip. Try a longer trip, or choose a producer per item.",
    dropped: "The list was too long. These are not included: {items}",
    how: "How we make the plan",
    own_h: "Rather choose yourself?",
    own_p: "See up to five producers for each item, sorted by distance.",
    own_btn: "Choose a producer per item",
    you_wrote: "You wrote “{amount}”. Check the quantity.",
  },
};

/** What the script reads as C.__plan. */
export function planScriptCopy(lang: Lang): Record<string, string> {
  return PLAN_COPY[lang === "en" ? "en" : "no"];
}

type Escape = (s: string) => string;

/** Step 1: one field for the list, the place and how far to drive. */
export function planStep1(lang: Lang, c: Record<string, string>, e: Escape): string {
  const p = planScriptCopy(lang);
  const option = (value: string, key: string) => `<option value="${value}">${e(p[key]!)}</option>`;
  return `<section class="hl-step" id="hl-s1">
        <h2>${e(c.step1!)}</h2>
        <div class="hl-row"><label>${e(p.list_label!)}<textarea id="hl-list" rows="8" maxlength="${SHOPPING_TEXT_MAX_LENGTH}" autocomplete="off" aria-describedby="hl-list-hint" placeholder="${e(p.list_ph!).replace(/\n/g, "&#10;")}"></textarea></label></div>
        <p class="hl-hint" id="hl-list-hint">${e(p.list_hint!)}</p>
        <div class="hl-row">
          <label>${e(c.place_label!)}<input type="text" id="hl-place" maxlength="80" autocomplete="address-level2" placeholder="${e(c.place_ph!)}"></label>
          <label>${e(p.drive_label!)}<select id="hl-drive">${option("", "d_auto")}${option("30", "d_30")}${option("90", "d_90")}${option("120", "d_120")}${option("delivery", "d_delivery")}</select></label>
        </div>
        <div id="hl-msg1" class="hl-msg" hidden role="alert"></div>
        <div class="hl-actions"><button type="button" class="hl-btn primary" id="hl-find">${e(c.find!)}</button></div>
      </section>`;
}

/** Step 2: the plans, then the choice per item. */
export function planStep2(lang: Lang, c: Record<string, string>, e: Escape): string {
  const p = planScriptCopy(lang);
  return `<section class="hl-step" id="hl-s2" hidden>
        <h2>${e(c.step2!)}</h2>
        <div id="hl-plans"></div>
        <p class="hl-hint"><a href="${localizedPath(SLIK_RANGERER_VI_PATH, lang)}">${e(p.how!)}</a></p>
        <div id="hl-own">
          <h3>${e(p.own_h!)}</h3>
          <p class="hl-hint">${e(p.own_p!)}</p>
          <button type="button" class="hl-btn" id="hl-own-btn">${e(p.own_btn!)}</button>
        </div>
        <div id="hl-offers"></div>
        <div id="hl-msg2" class="hl-msg" hidden role="alert"></div>
        <div class="hl-actions">
          <button type="button" class="hl-btn" id="hl-back1">${e(c.back!)}</button>
          <button type="button" class="hl-btn primary" id="hl-next2" hidden>${e(c.next_summary!)}</button>
        </div>
      </section>`;
}

/** Styles for the old look; the new look has its own (rfb-handleliste-v2.ts). */
export const PLAN_CSS = `
  .hl-wrap select{padding:9px 10px;border:1px solid #cfd3c8;border-radius:8px;font:inherit;width:100%;box-sizing:border-box;background:#fff}
  .hl-btn[hidden],#hl-own[hidden]{display:none}
  .hl-plan{border:1px solid #e4e2da;border-radius:10px;padding:14px;margin:0 0 12px}
  .hl-plan.top{border-color:#2c5b3f;background:#f2f7f3}
  .hl-plan h3{font-size:1.05rem;margin:0 0 4px}
  .hl-plan ol{list-style:decimal;margin:10px 0;padding-left:22px}
  .hl-plan li{margin:0 0 10px}
  .hl-plan ul,.hl-rest{list-style:disc;margin:4px 0;padding-left:18px;font-size:.9rem}
  .hl-line{margin:0 0 10px}
  .hl-line label{display:inline-flex;align-items:center;gap:8px;font-size:.85rem;margin-top:4px}
  .hl-line input[type=number]{width:80px}
`;

/** One piece of the page's script, and what is put in its place. */
interface Swap { from: string; to: string; until?: string }

const SCRIPT_PLAN = String.raw`  // ── step 2: plans (shopping planner) ──
  var P = C.__plan, own = null, list = [];
  function fill(t, v){ return String(t).replace(/\{(\w+)\}/g, function(_, k){ return v[k] == null ? '' : String(v[k]); }); }
  // «2 kg», «12»: a whole number and a unit. Anything else («½ kg», «3-4») is null and is passed on as written.
  function amountOf(a){
    var m = /^(\d{1,4})(?: ?([^\d\s.,\/–-]{1,12})\.?)?$/.exec(String(a || '').trim());
    return m && parseInt(m[1], 10) > 0 ? { n: parseInt(m[1], 10), unit: m[2] || '' } : null;
  }
  function unitName(u){
    u = String(u || '').toLowerCase().replace(/\.$/, '');
    return u === 'kilo' ? 'kg' : u === 'liter' ? 'l' : u === 'stykk' || u === 'stykker' ? 'stk' : u;
  }
  // How many of the producer's unit to order. The amount in the list counts only in the same unit: «12 egg» is never 12 trays.
  function setQty(c){
    if (c.item.qtyFor === c.offer.product_id) return;
    var a = amountOf(c.item.amount), u = unitName(c.offer.unit);
    c.item.fits = !c.item.amount || !!(a && a.n < 100 && u && unitName(a.unit || 'stk') === u);
    c.item.qty = c.item.amount && c.item.fits ? a.n : 1;
    c.item.qtyFor = c.offer.product_id;
  }
  function priceText(o){ return typeof o.price_nok === 'number' ? ' · ' + o.price_nok + ' kr' + (o.unit ? '/' + o.unit : '') : ''; }
  function wanted(it){ return (it.amount ? it.amount + ' ' : '') + it.term; }
  // The product's name, when it says more than the item does; and the place, when the farm's name does not have it.
  function asListed(sep, item, product){ return product && String(product).toLowerCase() !== String(item).toLowerCase() ? sep + product : ''; }
  function farm(name, place){ name = String(name || ''); return name + (place && name.toLowerCase().indexOf(String(place).toLowerCase()) < 0 ? ', ' + place : ''); }
  function lineNode(c){
    var o = c.offer, name = String((o.producer || {}).name || '');
    var box = mk('div', { cls: 'hl-line' }, [mk('div', { cls: 'hl-meta', text: wanted(c.item) + ' — ' + name + asListed(': ', c.item.term, o.product_name) + priceText(o) })]);
    if (!isOrderable(o)) return box;
    setQty(c);
    var q = mk('input', { type: 'number', min: '1', max: '99', value: String(c.item.qty), inputmode: 'numeric', autocomplete: 'off' });
    q.addEventListener('input', function(){ var n = parseInt(q.value, 10); if (n > 0 && n < 100) c.item.qty = n; });
    q.addEventListener('change', function(){ q.value = String(c.item.qty); });
    box.appendChild(mk('label', null, [C.qty_label + (o.unit ? ' (' + o.unit + ')' : ''), q]));
    if (!c.item.fits) box.appendChild(mk('div', { cls: 'hl-meta', text: fill(P.you_wrote, { amount: c.item.amount }) }));
    return box;
  }
  function wishOf(c){
    var id = (c.offer.producer || {}).agent_id, term = c.item.term;
    if (isOrderable(c.offer)) { setQty(c); return { term: term, qty: c.item.qty, product_id: c.offer.product_id, agent_id: id }; }
    var a = amountOf(c.item.amount);
    if (a) return { term: term, qty: a.n, unit_hint: a.unit || null, agent_id: id };
    return { term: term + (c.item.amount ? ' (' + c.item.amount + ')' : ''), qty: 1, agent_id: id };
  }

  function makePlan(){
    var text = (el('hl-list').value || '').trim(), place = (el('hl-place').value || '').trim(), drive = el('hl-drive').value;
    if (!text || !place) { msg('hl-msg1', C.err_fields); return; }
    msg('hl-msg1', '');
    var body = { text: text, near: place };
    if (drive === 'delivery') body.fulfilment = 'delivery'; else if (drive) body.max_minutes = parseInt(drive, 10);
    var btn = el('hl-find'); btn.disabled = true; btn.textContent = P.planning;
    var done = function(problem){ btn.disabled = false; btn.textContent = C.find; msg('hl-msg1', problem || ''); };
    api('POST', '/api/marketplace/catalog/shopping-plan', body).then(function(r){
      var b = r.body || {};
      if (r.status !== 200) { done(errText(r)); return; }
      if (b.status === 'needs_items') { done(C.err_fields); return; }
      if (b.status !== 'ok' && b.status !== 'no_plan') { done(C.err_place); return; }
      done();
      state.place = place; list = Array.isArray(b.items) ? b.items : []; own = null;
      clear(el('hl-offers')); el('hl-own').hidden = false; el('hl-next2').hidden = true; msg('hl-msg2', '');
      renderPlans(b, drive === 'delivery'); show('hl-s2');
    }).catch(function(){ done(C.error_generic); });
  }

  function renderPlans(r, delivery){
    var box = el('hl-plans'); clear(box);
    var plans = Array.isArray(r.plans) ? r.plans : [];
    if (r.items_dropped && r.items_dropped.length) box.appendChild(mk('div', { cls: 'hl-msg', text: fill(P.dropped, { items: r.items_dropped.join(', ') }) }));
    if (!plans.length) box.appendChild(mk('div', { cls: 'hl-msg', text: P.no_plan }));
    else {
      box.appendChild(mk('p', { cls: 'hl-hint', text: delivery ? P.delivery_note : P.listed_note }));
      if (r.limits && r.limits.extended) box.appendChild(mk('p', { cls: 'hl-hint', text: fill(P.extended, { n: r.limits.max_minutes }) }));
    }
    plans.forEach(function(plan, i){ box.appendChild(planNode(plan, i, r.items_total, delivery)); });
    if (r.not_covered && r.not_covered.length) {
      if (plans.length) box.appendChild(mk('h3', { text: P.rest_h }));
      var rest = mk('ul', { cls: 'hl-rest' });
      r.not_covered.forEach(function(x){
        var at = (x.producers || [])[0];
        var why = fill(at ? P[x.reason] : P.not_listed, at ? { producer: farm(at.name, at.place) + (farm(at.name, at.place) === at.name ? '' : ','), product: at.product } : {});
        var href = at && safeHref(at.profile_url);
        rest.appendChild(mk('li', null, [x.item + ': ' + why + ' ', href ? mk('a', { href: href, text: C.profile }) : null]));
      });
      box.appendChild(rest);
    }
  }

  function planNode(plan, i, total, delivery){
    var title = plan.best_for.map(function(g){ return P[g]; }).join(' · ');
    var facts = [fill(P.covered, { n: plan.items_covered, total: total }), plan.stops.length === 1 ? P.stop_one : fill(P.stops, { n: plan.stops.length })];
    if (!delivery && plan.drive_minutes != null) facts.push(fill(plan.drive_approximate ? P.drive_about : P.drive, { n: plan.drive_minutes }));
    var card = mk('div', { cls: 'hl-plan' + (i === 0 ? ' top' : '') }, [mk('h3', { text: title }), mk('div', { cls: 'hl-meta', text: facts.join(' · ') })]);
    if (!delivery && plan.drive_minutes == null) card.appendChild(mk('div', { cls: 'hl-meta', text: plan.same_area ? P.same_area : P.drive_unknown }));
    if (!delivery && plan.drive_approximate) card.appendChild(mk('div', { cls: 'hl-meta', text: P.about_note }));
    var stops = mk('ol');
    plan.stops.forEach(function(s){
      var li = mk('li', null, [
        mk('span', { cls: 'hl-name', text: farm(s.name, s.place) }),
        mk('span', { cls: 'hl-badge' + (s.can_order ? '' : ' warn'), text: s.can_order ? C.can_order : C.contact_only })
      ]);
      var goods = mk('ul');
      s.items.forEach(function(l){ goods.appendChild(mk('li', { text: wanted({ term: l.item, amount: l.quantity }) + asListed(' — ', l.item, l.product) + priceText(l) })); });
      li.appendChild(goods);
      if (s.ask && s.ask.length) li.appendChild(mk('div', { cls: 'hl-meta', text: P.ask + s.ask.map(function(l){ return fill(P.ask_line, { item: l.item, product: l.product }); }).join(', ') }));
      if (s.delivery_text) li.appendChild(mk('div', { cls: 'hl-meta', text: C.producer_says + ' ' + s.delivery_text }));
      var links = mk('div', { cls: 'hl-meta hl-links' }), tel = telHref(s.phone), href = safeHref(s.profile_url);
      if (tel) links.appendChild(mk('a', { href: tel, text: C.call + ' ' + s.phone }));
      if (href) links.appendChild(mk('a', { href: href, text: C.profile }));
      li.appendChild(links);
      stops.appendChild(li);
    });
    card.appendChild(stops);
    if (plan.missing && plan.missing.length) card.appendChild(mk('div', { cls: 'hl-meta', text: P.missing + plan.missing.join(', ') }));
    var pick = mk('button', { type: 'button', cls: 'hl-btn' + (i === 0 ? ' primary' : ''), text: P.pick });
    pick.addEventListener('click', function(){ choosePlan(plan); });
    card.appendChild(mk('div', { cls: 'hl-actions' }, [pick]));
    return card;
  }

  // A plan as the choices the rest of the page works with.
  function choosePlan(plan){
    var items = [], offers = [], byProduct = {};
    plan.stops.forEach(function(s){
      s.items.forEach(function(l){
        var id = l.can_order ? l.product_id : null;
        // Two lines met by the same product are one order line.
        if (id && byProduct[id]) { byProduct[id].term += ', ' + wanted({ term: l.item, amount: l.quantity }); return; }
        var it = { term: l.item, amount: l.quantity || '' };
        if (id) byProduct[id] = it;
        items.push(it);
        offers.push([{
          producer: { agent_id: s.producer_id, name: s.name, can_order: s.can_order, phone: s.phone, profile_url: s.profile_url, vcard_url: '/api/marketplace/agents/' + encodeURIComponent(s.producer_id) + '/vcard' },
          product_id: id, product_name: l.product, price_nok: l.price_nok, unit: l.unit, producer_confirmed: l.confirmed === true,
          food_info: l.food_info, stock_confirmed_at: l.stock_confirmed_at, needs_producer_confirmation: l.needs_producer_confirmation, auto_confirm: l.auto_confirm
        }]);
      });
    });
    state.items = items; state.offers = offers; state.picks = items.map(function(){ return 0; });
    toSummary();
  }
  // Back from a chosen plan: the choices per item, if any were made, are the current ones again.
  function useOwn(){ if (own) { state.items = own.items; state.offers = own.offers; state.picks = own.picks; } }

  // ── step 2, below the plans: a producer per item ──
  function chooseOwn(){
    var items = list.map(function(l){ return { term: String(l.item).slice(0, 80), amount: l.quantity || '' }; });
    var btn = el('hl-own-btn'); btn.disabled = true; msg('hl-msg2', '');
    Promise.all(items.map(function(it){
      return api('GET', '/api/marketplace/catalog/offers?q=' + encodeURIComponent(it.term) + '&near=' + encodeURIComponent(state.place) + '&radius_km=50&limit=5');
    })).then(function(rs){
      btn.disabled = false;
      var good = rs.filter(function(r){ return r.status === 200; });
      // All or nothing: an item whose search failed must not look like an item nobody has.
      if (good.length < rs.length) { msg('hl-msg2', errText(rs.filter(function(r){ return r.status !== 200; })[0])); return; }
      own = { items: items, picks: items.map(function(){ return null; }), offers: rs.map(function(r){
        var b = r.body || {};
        return (Array.isArray(b.offers) ? b.offers.slice(0, 5) : []).concat(Array.isArray(b.category_matches) ? b.category_matches : []).slice(0, 5);
      }) };
      useOwn(); renderOffers(); el('hl-own').hidden = true; el('hl-next2').hidden = false;
    }).catch(function(){ btn.disabled = false; msg('hl-msg2', C.error_generic); });
  }

  // A link with a list has it after «#», which is never sent. It is taken out of the address at once.
  function fromLink(){
    var h = '';
    try { h = String(location.hash || ''); } catch(_) {}
    if (h.indexOf('#varer=') !== 0) return false;
    try { history.replaceState(null, '', location.pathname + location.search); } catch(_) {}
    h.slice(1).split('&').forEach(function(part){
      var i = part.indexOf('='), v = '';
      try { v = decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' ')); } catch(_) {}
      if (part.slice(0, i) === 'varer') el('hl-list').value = v.slice(0, Number(C.__list_max));
      if (part.slice(0, i) === 'sted') el('hl-place').value = v.slice(0, 80);
    });
    return true;
  }
  function openLink(){
    if (!fromLink()) return false;
    show('hl-s1');
    if (el('hl-list').value && el('hl-place').value) makePlan();
    return true;
  }

`;

const SWAPS: Swap[] = [
  { from: "  // ── step 2: offers ──\n", until: "  // Skive 4: food information", to: SCRIPT_PLAN },
  { from: "text: it.term + ' × ' + it.qty })", to: "text: wanted(it) })" },
  { from: "        box.appendChild(mk('div', { cls: 'hl-meta', text: c.item.qty + ' × ' + c.item.term", until: "        foodNodes(c.offer)", to: "        box.appendChild(lineNode(c));\n" },
  {
    from: "      // Sequential: a chosen product can only back one wish", until: "    }).then(function(){\n      var body = { buyer_ref: cart.buyer_ref, website:",
    // One call for the whole list: two per item would meet the cart's own limit at ten items.
    to: "      return api('POST', '/api/marketplace/cart/' + encodeURIComponent(cart.cart_id) + '/wishes', { buyer_ref: cart.buyer_ref, wishes: ch.map(wishOf) }).then(function(w){\n        if (w.status !== 201) throw w;\n        (w.body.notes || []).forEach(function(e){ var why = serverReason({ error: e }); if (why && notes.indexOf(why) < 0) notes.push(why); });\n      });\n",
  },
  {
    from: "  el('hl-add').addEventListener('click', function(){ addRow('', 1); });\n  el('hl-find').addEventListener('click', fetchOffers);\n",
    to: "  el('hl-find').addEventListener('click', makePlan);\n  el('hl-own-btn').addEventListener('click', chooseOwn);\n",
  },
  { from: "function(){ show('hl-s2'); });", to: "function(){ useOwn(); show('hl-s2'); });" },
  { from: "clear(el('hl-rows')); if (el('hl-pre')) el('hl-pre').hidden = true; addRow('', 1); show('hl-s1');", to: "el('hl-list').value = ''; show('hl-s1');" },
  { from: "    addRow('', 1);\n    if (saved &&", to: "    // Also a new link opened in the same tab, which does not load the page again.\n    try { addEventListener('hashchange', openLink); } catch(_) {}\n    if (!openLink() && saved &&" },
];

/**
 * The page's script with the planner's parts in place of its own. `missed`
 * names the pieces that were not found exactly once: a test holds it empty, so
 * a change in handleliste-page.ts cannot quietly drop one.
 */
export function withPlannerScript(script: string): { script: string; missed: string[] } {
  const missed: string[] = [];
  let out = script;
  for (const s of SWAPS) {
    const at = out.indexOf(s.from);
    const end = at < 0 ? -1 : s.until ? out.indexOf(s.until, at) : at + s.from.length;
    if (at < 0 || end < 0 || out.indexOf(s.from, at + 1) >= 0) { missed.push(s.from.trim().slice(0, 60)); continue; }
    out = out.slice(0, at) + s.to + out.slice(end);
  }
  return { script: out, missed };
}
