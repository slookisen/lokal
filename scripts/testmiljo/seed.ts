/**
 * Testmiljø — slice 1: invented seed data for a local copy of the platform.
 *
 * Builds the three SQLite databases FROM SCRATCH:
 *   - Rett fra Bonden  (lokal.db,       the app reads it via DB_PATH)
 *   - Finn-tannlege    (dental.db,      via DENTAL_DB_PATH)
 *   - Opplevagent      (experiences.db, via EXPERIENCES_DB_PATH)
 *
 * The schema comes from the app's own schema-init code (src/database/init.ts,
 * init-dental.ts, init-experiences.ts) — no CREATE TABLE is copied here, and
 * every insert names real columns, so a renamed column fails the seed loudly.
 *
 * Safety: never reads prod or the network. Refuses to run when NODE_ENV is
 * "production" or FLY_APP_NAME / FLY_MACHINE_ID is set, refuses any target
 * file that is not directly in `<repo>/.testmiljo/` (or in a `.testmiljo/`
 * under the OS temp dir, for the tests), and refuses symlinked target files.
 *
 * Deterministic: fixed ids, fixed created_at stamps (SEED_BASE), and visit /
 * order times and product stock stamps relative to the UTC day the seed runs
 * (so "upcoming" stays upcoming and stock stays fresh). Two runs give identical row counts per table.
 *
 * Usage:
 *   npx tsx scripts/testmiljo/seed.ts                       (→ <repo>/.testmiljo/)
 *   npx tsx scripts/testmiljo/seed.ts --dir <…/.testmiljo>
 *   npx tsx scripts/testmiljo/seed.ts --rfb <p> --dental <p> --experiences <p>
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type BetterSqlite3 from "better-sqlite3";

export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const TESTMILJO_DIR_NAME = ".testmiljo";
export const DEFAULT_DIR = path.join(REPO_ROOT, TESTMILJO_DIR_NAME);

export interface SeedPaths {
  rfb: string;
  dental: string;
  experiences: string;
}

export function defaultPaths(dir: string = DEFAULT_DIR): SeedPaths {
  return {
    rfb: path.join(dir, "lokal.db"),
    dental: path.join(dir, "dental.db"),
    experiences: path.join(dir, "experiences.db"),
  };
}

/** Why the seed must not run in this environment, or null when it may. */
export function refuseReason(env: NodeJS.ProcessEnv = process.env): string | null {
  if ((env.NODE_ENV || "").trim().toLowerCase() === "production") {
    return "NODE_ENV=production er satt — testmiljøet kjører aldri i produksjon.";
  }
  if (env.FLY_APP_NAME) return "FLY_APP_NAME er satt — dette ser ut som en Fly-maskin, ikke en lokal maskin.";
  if (env.FLY_MACHINE_ID) return "FLY_MACHINE_ID er satt — dette ser ut som en Fly-maskin, ikke en lokal maskin.";
  return null;
}

/**
 * Realpath of `p`, also when `p` (or a tail of it) does not exist yet: the
 * deepest existing ancestor is resolved and the missing tail appended.
 */
export function realpathLoose(p: string): string {
  const resolved = path.resolve(p);
  const tail: string[] = [];
  let cur = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = up;
    }
  }
}

/** True when `child` is `parent` itself or lies below it (both already absolute/real). */
function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/** SQLite sidecar files that belong to a database file. */
export const DB_SIDECARS = ["-wal", "-shm", "-journal"] as const;

/** Throws when `p` exists as a symlink (a broken symlink included). */
export function assertNotSymlink(p: string): void {
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(p);
  } catch {
    return; // does not exist
  }
  if (st.isSymbolicLink()) {
    throw new Error(`${p} er en symbolsk lenke — testmiljøet følger ikke lenker. Avbryter.`);
  }
}

/**
 * Throws unless `dir` is an allowed `.testmiljo` directory: the repo's own
 * `<REPO_ROOT>/.testmiljo`, or `<tmpdir>/<one dir>/.testmiljo` (mkdtemp style,
 * what the tests use) when that is not inside the repo and the OS temp dir is
 * not the filesystem root (TMPDIR=/ would otherwise allow anything). Compared by realpath, so a symlinked parent
 * cannot point the guard elsewhere. Returns the resolved (non-real) path.
 */
export function assertTestmiljoDir(dir: string): string {
  const resolved = path.resolve(dir);
  const real = realpathLoose(resolved);
  const outside = new Error(`Mappen ${resolved} er ikke en godkjent ${TESTMILJO_DIR_NAME}/-mappe — avbryter.`);
  if (path.basename(resolved) !== TESTMILJO_DIR_NAME || path.basename(real) !== TESTMILJO_DIR_NAME) throw outside;
  if (real === realpathLoose(DEFAULT_DIR)) return resolved;
  const realTmp = realpathLoose(os.tmpdir());
  const tmpIsRoot = path.dirname(realTmp) === realTmp;
  const parent = path.dirname(real);
  if (!tmpIsRoot && path.dirname(parent) === realTmp && !isWithin(real, realpathLoose(REPO_ROOT))) return resolved;
  throw outside;
}

/**
 * Throws unless `p` is a file directly inside an allowed `.testmiljo`
 * directory (see assertTestmiljoDir) that is not itself a symlink, and
 * neither it nor its SQLite sidecar files exist as symlinks.
 */
export function assertInsideTestmiljo(p: string): string {
  if (!p || p === ":memory:") throw new Error(`Ugyldig databasesti: «${p}»`);
  const resolved = path.resolve(p);
  try {
    assertTestmiljoDir(path.dirname(resolved));
  } catch {
    throw new Error(`Databasestien ${resolved} ligger utenfor en ${TESTMILJO_DIR_NAME}/-mappe — avbryter.`);
  }
  // Same rule as snapshot.ts: the .testmiljo directory itself may not be a link.
  assertNotSymlink(path.dirname(resolved));
  assertNotSymlink(resolved);
  for (const suffix of DB_SIDECARS) assertNotSymlink(resolved + suffix);
  return resolved;
}

function removeDbFiles(p: string): void {
  for (const suffix of ["", ...DB_SIDECARS]) {
    const f = p + suffix;
    assertNotSymlink(f);
    if (fs.existsSync(f)) fs.rmSync(f, { force: true });
  }
}

// ── Fixed time base ─────────────────────────────────────────────────────
/** created_at / verified_at stamps: one fixed instant, never "now". */
export const SEED_BASE = "2026-11-01T09:00:00.000Z";

function baseMinus(days: number): string {
  return new Date(Date.parse(SEED_BASE) - days * 86400000).toISOString();
}

/** Today 00:00 UTC — anchor for visit/order times that must stay future/past. */
function dayAnchor(): number {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Naive "YYYY-MM-DDTHH:MM" (the gardssalg slot_at format) `days` from today at `hour`. */
function slotAt(days: number, hour = 13): string {
  return new Date(dayAnchor() + days * 86400000 + hour * 3600000).toISOString().slice(0, 16);
}

function isoFromToday(days: number, hour = 12): string {
  return new Date(dayAnchor() + days * 86400000 + hour * 3600000).toISOString();
}

/** YYYY-MM-DD on `day` of the previous calendar month (Europe/Oslo). */
function lastMonthDay(day: number): string {
  const [y, m] = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit" })
    .format(new Date()).split("-").map((v) => parseInt(v, 10));
  return new Date(Date.UTC(y, m - 2, day)).toISOString().slice(0, 10);
}

// ── Helpers ─────────────────────────────────────────────────────────────
/** Deterministic UUID-shaped id: group (1 hex digit) + running number. */
function tid(group: number, n: number): string {
  return `00000000-0000-4000-800${group.toString(16)}-${n.toString().padStart(12, "0")}`;
}

function insert(db: BetterSqlite3.Database, table: string, row: Record<string, unknown>): void {
  const cols = Object.keys(row);
  const sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`;
  const params: Record<string, unknown> = {};
  for (const c of cols) {
    const v = row[c];
    params[c] = v !== null && typeof v === "object" ? JSON.stringify(v) : typeof v === "boolean" ? (v ? 1 : 0) : v;
  }
  db.prepare(sql).run(params);
}

function openFresh(p: string): BetterSqlite3.Database {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require("better-sqlite3") as typeof BetterSqlite3;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  removeDbFiles(p);
  const db = new Database(p);
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  return db;
}

// ── Rett fra Bonden ─────────────────────────────────────────────────────
interface RfbAgentSpec {
  n: number;
  name: string;
  city: string;
  lat: number;
  lng: number;
  /** The position is the street address itself (agents.geo_precision 'address'): the profile gets a route in «Veien dit». Absent = unknown, as before. */
  exact?: boolean;
  url?: string;
  orgNr?: string;
  /** Godkjent av Debio (agents.debio_verified = 1), i testmiljøet uten synk mot registeret. */
  debio?: boolean;
  categories: string[];
  about: string;
  owner?: { name: string; email: string; claimedAt: string };
  curatedFields?: Record<string, unknown>;
  /**
   * The internal cross-check passed (agent_knowledge.verification_status =
   * 'verified', not second-line only) — one of the requirements of the
   * real-order gate (cart-service.ts isEligibleForRealOrder), so without it
   * «Ta imot bestillinger» cannot be switched on. Absent = 'unverified'.
   */
  checked?: boolean;
  /**
   * Slice 6 (punkt 4 A, dev-request 2026-11-06-rfb-krav-for-portal-og-okter-
   * ved-eierskifte): the owner took over with a rule-1 code that went to a
   * free-mail farm address — the claim carries recommendation
   * 'farm_email_free_mail' and the profile has no «Verifisert» badge
   * (is_verified 0) until an admin has reviewed it.
   */
  badgeWithheld?: boolean;
  /**
   * The withheld badge (badgeWithheld) was declined by an admin
   * (claim-review-reject on the badge_review entry): the claim carries
   * badge_declined_at, and the owner's «Bestillinger» card reads
   * OWNER_BADGE_DECLINED_TEXT. Implies badgeWithheld.
   */
  badgeDeclined?: boolean;
}

/**
 * «Produsentløftet» P2 (A2A dev-request 2026-12-15-produsentloftet-p2-
 * forsidene-ryddes): what the tidied front page shows besides the producers.
 * One conversation where a buyer asked for potatoes near Gjøvik and got the
 * automatic answer about «Testgården Varebod» (part 2 of the front page, and
 * /samtaler), and one market network, «Testmarkedet», for the search page and
 * /markedsnettverk. The network is a row in `agents` like the real ones
 * (umbrella_type set), without an owner.
 */
function seedForsideV2(db: BetterSqlite3.Database): void {
  const conversationId = tid(11, 1);
  const asked = isoFromToday(-1, 9);
  insert(db, "conversations", {
    id: conversationId, buyer_agent_id: null, seller_agent_id: tid(1, 3), status: "open",
    query_text: "poteter i nærheten av Gjøvik", created_at: asked, updated_at: asked,
  });
  insert(db, "messages", {
    id: tid(11, 2), conversation_id: conversationId, sender_role: "buyer", sender_agent_id: null,
    content: "poteter i nærheten av Gjøvik", message_type: "text", metadata: {}, created_at: asked,
  });
  insert(db, "messages", {
    id: tid(11, 3), conversation_id: conversationId, sender_role: "seller", sender_agent_id: tid(1, 3),
    // The shape of a real automatic answer (conversation-service.ts): what
    // the profile has, the opening hours, then the contact part, the profile
    // link and the closing line. The front page shows it up to the contact part.
    content: "Automatisk svar fra Rett fra Bonden.\nIfølge profilen til Testgården Varebod har de dette som passer søket:\n• Testpoteter — 30 kr/kg\n\n🕐 Åpningstider: lørdag 10:00–14:00\n\nKontakt:\n📍 Testveien 3, 2303 Gjøvik\n✉️ post@testgard-3.invalid\n\n🔗 Se profilen til Testgården Varebod: http://localhost/produsent/testgarden-varebod\n\nTa kontakt med Testgården Varebod direkte for spørsmål eller bestilling.",
    message_type: "info", metadata: { autoGenerated: true }, created_at: asked,
  });

  const networkId = tid(11, 4);
  insert(db, "agents", {
    id: networkId,
    name: "Testmarkedet",
    description: "Oppdiktet markedsnettverk for testmiljøet.",
    provider: "Testmarkedet",
    contact_email: "post@testmarkedet.invalid",
    url: "",
    role: "producer",
    api_key: "testmiljo-agent-nettverk",
    lat: 60.7945,
    lng: 11.068,
    city: "Hamar",
    radius_km: 25,
    categories: [],
    tags: ["testmiljo"],
    skills: [],
    capabilities: {},
    languages: ["no"],
    is_active: 1,
    is_verified: 0,
    created_at: baseMinus(30),
    last_seen_at: SEED_BASE,
    vertical_id: "rfb",
    origin: "discovery",
    is_vetted: 1,
    umbrella_type: "market_network",
    umbrella_member_count: 3,
  });
  insert(db, "agent_knowledge", {
    agent_id: networkId,
    about: "Oppdiktet markedsnettverk for testmiljøet, med tre oppdiktede lokallag.",
    data_source: "auto",
    curated_fields: {},
    verification_status: "unverified",
    verified_second_line: 0,
    created_at: baseMinus(30),
    updated_at: SEED_BASE,
    vertical_id: "rfb",
  });
}

function seedRfb(db: BetterSqlite3.Database): void {
  const agents: RfbAgentSpec[] = [
    {
      // 1. Profil uten eier
      n: 1, name: "Testgården Uteneier", city: "Hamar", lat: 60.7945, lng: 11.0680,
      // Samme org.nr. som «Testbryggeriet Stille» på Opplevagent, som derfor får vise «økologisk» (økologi S6).
      orgNr: "999000102", debio: true,
      categories: ["vegetables", "eggs"],
      about: "Oppdiktet gård uten eier. Brukes i testmiljøet for å vise en profil som ingen har tatt over ennå.",
    },
    {
      // 2. Profil med ny eier og ingen varer
      n: 2, name: "Testgården Nyeier", city: "Lillehammer", lat: 61.1153, lng: 10.4662,
      categories: ["dairy"],
      about: "Oppdiktet gård som nettopp har fått en eier, men som ikke har lagt inn varer.",
      owner: { name: "Nora Nyeier (test)", email: "nyeier@testgard-nyeier.invalid", claimedAt: baseMinus(1) },
    },
    {
      // 3. Eier med varer og bestillinger, sjekket profil: kan ta imot bestillinger
      // (dev-request 2026-11-29-rfb-smaafeil-fra-testen-av-eiersidene, punkt 7).
      n: 3, name: "Testgården Varebod", city: "Gjøvik", lat: 60.7957, lng: 10.6916,
      categories: ["vegetables", "meat", "honey"],
      about: "Oppdiktet gård med eier, varer og bestillinger i ulike tilstander.",
      owner: { name: "Vera Varebod (test)", email: "eier@testgard-varebod.invalid", claimedAt: baseMinus(40) },
      checked: true,
    },
    {
      // 4. Eier med nettside (lokal eksempelside). Usjekket profil med varer på
      // lager: «Ta imot bestillinger» avvises (punkt 2 i samme dev-request).
      n: 4, name: "Testgården Nettside", city: "Elverum", lat: 60.8819, lng: 11.5623,
      url: "http://localhost/eksempel",
      categories: ["fruit", "juice"],
      about: "Oppdiktet gård med eier og en registrert nettside som peker til en lokal eksempelside.",
      owner: { name: "Nils Nettside (test)", email: "eier@testgard-nettside.invalid", claimedAt: baseMinus(20) },
    },
    {
      // 5 + 6. Dublettgruppe: to aktive profiler med samme org.nr.
      n: 5, name: "Testgården Dublett", city: "Tynset", lat: 62.2760, lng: 10.7808,
      orgNr: "999000005", categories: ["meat"],
      about: "Oppdiktet gård som ligger i en dublettgruppe (samme org.nr. som «Testgården Dublett AS»).",
    },
    {
      n: 6, name: "Testgården Dublett AS", city: "Tynset", lat: 62.2771, lng: 10.7790,
      orgNr: "999000005", categories: ["meat"],
      about: "Den andre profilen i dublettgruppen — samme org.nr. som «Testgården Dublett».",
    },
    {
      // 7. Låst profil: kundekuraterte felt låst mot automatisk berikelse
      n: 7, name: "Testgården Låst", city: "Kongsvinger", lat: 60.1906, lng: 11.9977, exact: true,
      categories: ["bakery"],
      about: "Oppdiktet gård der om-teksten og åpningstidene er låst av kundeservice.",
      curatedFields: {
        about: { locked_at: baseMinus(5), by: "rfb-customer-service", thread_id: "testmiljo-thread-7", request_summary: "Testlås (oppdiktet)" },
        opening_hours: { locked_at: baseMinus(5), by: "rfb-customer-service", thread_id: "testmiljo-thread-7", request_summary: "Testlås (oppdiktet)" },
      },
    },
    {
      // 8. Eier uten «Verifisert»-merke: tok over med kode til gårdens kjente
      // gratis-e-postadresse (punkt 4 A). Merket venter på manuell vurdering
      // (admin claim-review-queue, «Manuell vurdering av merket»).
      n: 8, name: "Testgården Gratispost", city: "Brumunddal", lat: 60.8810, lng: 10.9390, exact: true,
      categories: ["eggs"],
      about: "Oppdiktet gård der eieren tok over med koden til en gratis e-postadresse, så merket «Verifisert» venter på vurdering.",
      owner: { name: "Gro Gratispost (test)", email: "gratispost@testgard-gratispost.invalid", claimedAt: baseMinus(2) },
      badgeWithheld: true,
    },
    {
      // 9. Eier med avslått «Verifisert»-merke: som 8, men en admin har avslått
      // merket (claim-review-reject). Kortet «Bestillinger» ber om lenke til
      // nettsiden eller org.nr.
      n: 9, name: "Testgården Avslått", city: "Moelv", lat: 60.9330, lng: 10.6990,
      categories: ["honey"],
      about: "Oppdiktet gård der eieren tok over med koden til en gratis e-postadresse, og merket «Verifisert» er avslått inntil gården er bekreftet.",
      owner: { name: "Aslak Avslått (test)", email: "avslatt@testgard-avslatt.invalid", claimedAt: baseMinus(3) },
      badgeWithheld: true,
      badgeDeclined: true,
    },
  ];

  for (const a of agents) {
    const id = tid(1, a.n);
    const slugPart = `testgard-${a.n}`;
    insert(db, "agents", {
      id,
      name: a.name,
      description: a.about,
      provider: a.name,
      contact_email: `post@${slugPart}.invalid`,
      url: a.url ?? "",
      role: "producer",
      api_key: `testmiljo-agent-${a.n}`,
      lat: a.lat,
      lng: a.lng,
      geo_precision: a.exact ? "address" : null,
      city: a.city,
      radius_km: 25,
      categories: a.categories,
      tags: ["testmiljo"],
      skills: [],
      capabilities: {},
      languages: ["no"],
      is_active: 1,
      is_verified: a.owner && !a.badgeWithheld ? 1 : 0,
      created_at: baseMinus(60 - a.n),
      last_seen_at: SEED_BASE,
      vertical_id: "rfb",
      org_nr: a.orgNr ?? null,
      debio_verified: a.debio ? 1 : 0,
      origin: "discovery",
      is_vetted: 1,
      claimed_at: a.owner?.claimedAt ?? null,
      claimed_via: a.owner ? "claim" : null,
      order_notifications_opt_in: a.n === 3 ? 1 : 0,
      order_notification_email: a.n === 3 ? a.owner!.email : null,
    });
    insert(db, "agent_knowledge", {
      agent_id: id,
      address: `Testveien ${a.n}`,
      postal_code: (2300 + a.n).toString(),
      website: a.url ?? null,
      phone: `+47 000 00 00${a.n}`,
      email: `post@${slugPart}.invalid`,
      about: a.about,
      opening_hours: [{ day: "lørdag", open: "10:00", close: "14:00" }],
      data_source: a.owner ? "hybrid" : "auto",
      curated_fields: a.curatedFields ?? {},
      verification_status: a.checked ? "verified" : "unverified",
      verified_second_line: 0,
      last_verified_at: a.checked ? SEED_BASE : null,
      created_at: baseMinus(60 - a.n),
      updated_at: SEED_BASE,
      vertical_id: "rfb",
    });
    if (a.owner) {
      // An owner = a verified claim (status 'verified'). claim_token stays NULL:
      // this slice builds no login (no usable owner credential is seeded).
      insert(db, "agent_claims", {
        id: tid(2, a.n),
        agent_id: id,
        claimant_name: a.owner.name,
        claimant_email: a.owner.email,
        verification_method: "email",
        status: "verified",
        source: "organic",
        created_at: a.owner.claimedAt,
        verified_at: a.owner.claimedAt,
        code_sent_to: a.owner.email,
        vertical_id: "rfb",
        // The seeded address is .invalid (no real mailbox); the recommendation
        // records the free-mail rule-1 route the owner took (punkt 4 A).
        ...(a.badgeWithheld ? { recommendation: "farm_email_free_mail" } : {}),
        ...(a.badgeWithheld && a.badgeDeclined ? { badge_declined_at: baseMinus(1), badge_decline_note: "Testavslag (oppdiktet)" } : {}),
      });
    }
  }

  seedForsideV2(db);

  // «Bla etter salgskanal» on /sok (first review of lokal#1830, R7): two of the
  // seeded producers in a sales channel, so the boxes show «2 produsenter»
  // and «1 produsent». The rows are the matcher's kind ('auto').
  for (const [n, slug, words, snippet] of [
    [3, "gardsbutikk", "gårdsbutikk", "Oppdiktet gård med eier, varer og bestillinger"],
    [4, "gardsbutikk", "gårdsbutikk", "Oppdiktet gård med egen nettside"],
    [3, "hjemlevering", "hjemlevering", "Oppdiktet gård med eier, varer og bestillinger"],
  ] as Array<[number, string, string, string]>) {
    insert(db, "agent_salgskanal", {
      agent_id: tid(1, n), category_slug: slug, source: "auto", matched_keywords: words, evidence_snippet: snippet,
      created_at: baseMinus(10), updated_at: SEED_BASE,
    });
  }

  // Varer — only on «Testgården Varebod» (3) and «Testgården Nettside» (4).
  // «Kjøp i nettbutikken» skive 2 (dev-request 2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-egen-butikk):
  // «Testepler» was approved from the owner's own website (source owner_import, a product page on the
  // website's host), so «Send kunden til nettbutikken min» can be switched on for «Testgården Nettside»
  // in «Mine valg» (RFB_WEBSHOP_LINK_ENABLED in the UNDER TEST block of testmiljo.env).
  const products: Array<{ agent: number; n: number; name: string; unit: string; price: number | null; category: string; availability?: string; fromWebsite?: string }> = [
    { agent: 3, n: 1, name: "Testpoteter", unit: "kg", price: 30, category: "vegetables" },
    { agent: 3, n: 2, name: "Testgulrøtter", unit: "kg", price: 35, category: "vegetables" },
    { agent: 3, n: 3, name: "Testlammelår", unit: "stk", price: 420, category: "meat" },
    { agent: 3, n: 4, name: "Testhonning", unit: "glass", price: 120, category: "honey", availability: "out_of_stock" },
    { agent: 4, n: 5, name: "Testeplemost", unit: "liter", price: 60, category: "juice" },
    { agent: 4, n: 6, name: "Testepler", unit: "kg", price: 40, category: "fruit", fromWebsite: "http://localhost/eksempel/testepler" },
    // T19a: a product without a price, for «Legg inn pris» in «Varer».
    { agent: 4, n: 7, name: "Testkirsebær", unit: "kg", price: null, category: "fruit" },
  ];
  for (const p of products) {
    insert(db, "products", {
      id: tid(3, p.n),
      agent_id: tid(1, p.agent),
      name: p.name,
      name_norm: p.name.toLowerCase(),
      description: `${p.name} (oppdiktet testvare)`,
      unit: p.unit,
      price_nok: p.price,
      availability: p.availability ?? "in_stock",
      category: p.category,
      source: p.fromWebsite ? "owner_import" : "owner",
      ...(p.fromWebsite ? { source_url: p.fromWebsite, fetched_at: baseMinus(10) } : {}),
      // As the owner portal writes an owner's own row (owner-orderability.ts
      // addOwnerProduct / «Bekreft at varen er på lager»): producer-stated and
      // fresh, so the real-order gate counts it (punkt 7 / AK7). The stamp is
      // relative to the seed day, so it stays inside the stock window.
      availability_source: "producer_dashboard",
      availability_updated_at: isoFromToday(-1, 9),
      created_at: baseMinus(10),
      updated_at: baseMinus(10),
      owner_confirmed_at: baseMinus(10),
    });
  }

  // Ubehandlede forslag til «Testgården Nettside» (4): «Varene dine er hentet»-kortet i eierportalen
  // (dev-request 2026-11-29-rfb-varer-klare-ved-forste-innlogging). En henting ved overtakelse
  // (kampanje 'owner-prefetch') i går, fire forslag med status 'pending', ett lest av språkmodell-laget
  // (tier 'llm' = «Sjekk prisen») og ett uten pris på nettsiden («Pris ikke oppgitt», K17 punkt 7).
  // Ingen varer er lagt inn av dem; products er urørt.
  {
    const fetchedAt = new Date(Date.now() - 86400000).toISOString().slice(0, 19).replace("T", " ");
    const runId = "testmiljo-forslag-1";
    insert(db, "product_import_runs", {
      id: runId,
      mode: "owner_fetch",
      status: "completed",
      params_json: JSON.stringify({ website: "http://localhost/eksempel" }),
      profiles_total: 1,
      profiles_done: 1,
      llm_call_cap: 1,
      agent_id: tid(1, 4),
      campaign: "owner-prefetch",
      outcome: "ok",
      tier: "llm",
      count_new: 4,
      created_at: fetchedAt,
      finished_at: fetchedAt,
    });
    // «Testsyltetøy» has variants in the shop (dev-request 2026-11-21-rfb-produktimport-lagerstatus-og-
    // fullstendighet, punkt 2): the suggestion shows «Finnes i: Jordbær, Bringebær, Solbær».
    const suggestions: Array<{ n: number; name: string; price: number | null; unit: string | null; tier: string; variants?: string[] }> = [
      { n: 1, name: "Testsyltetøy", price: 65, unit: "glass", tier: "structured", variants: ["Jordbær", "Bringebær", "Solbær"] },
      { n: 2, name: "Testeplesaft", price: 45, unit: "liter", tier: "structured" },
      { n: 3, name: "Testkvede", price: 38, unit: "kg", tier: "llm" },
      { n: 4, name: "Testrømme", price: null, unit: null, tier: "structured" },
    ];
    for (const c of suggestions) {
      insert(db, "product_import_candidates", {
        id: `testmiljo-forslag-1-${c.n}`,
        run_id: runId,
        agent_id: tid(1, 4),
        position: c.n,
        name: c.name,
        name_norm: c.name.toLowerCase(),
        price_nok: c.price,
        price_text: c.price === null ? "" : `${c.price} kr`,
        unit: c.unit,
        price_is_from: 0,
        price_excl_vat: 0,
        tier: c.tier,
        source_url: "http://localhost/eksempel",
        rules_json: "[]",
        fetched_at: fetchedAt,
        status: "pending",
        created_at: fetchedAt,
        variant_names_json: c.variants ? JSON.stringify(c.variants) : null,
      });
    }
  }

  // «Produsentløftet» P3 (A2A dev-request 2026-12-15-produsentloftet-p3-
  // synlighetsrapporten-ut): numbers for the quarterly owner report, all dated
  // in the latest finished quarter (the period the report covers today), with
  // Google's numbers fetched after they settled.
  //   «Testgården Nyeier» (2): every line, the click sentence too; three
  //     searches (one of them twice) and no products → the report shows
  //     «Dette spurte folk om da de fant deg» and «Én ting du kan gjøre».
  //   «Testgården Varebod» (3): only «Vist i Google-søk», without the click
  //     sentence; the AI answers and the assistants are below their thresholds.
  //     No searches and nothing missing → neither section.
  //   «Testgården Nettside» (4): every number below its threshold → no report
  //     (`no_lines`). The owners Google does not list (0) get none either.
  // The assistants are counted from the period's second day, so the line says
  // «telt fra», and one day has only `no_list` (an unknown day).
  // The MX cache rows answer the Microsoft hold's lookup for the seeded
  // owners' .invalid domains (nothing is looked up from here).
  const { defaultReportMonth, parseReportMonth } = require("../../src/services/owner-monthly-report") as typeof import("../../src/services/owner-monthly-report");
  const { ensureProfileGoogleTables } = require("../../src/services/profile-google-numbers") as typeof import("../../src/services/profile-google-numbers");
  const period = parseReportMonth(defaultReportMonth())!;
  /** Day `n` of the period, 1 = its first. */
  const periodDay = (n: number) => new Date(Date.parse(`${period.from}T00:00:00Z`) + (n - 1) * 86400000).toISOString().slice(0, 10);
  ensureProfileGoogleTables(db);
  for (const kind of ["search", "ai"]) {
    insert(db, "profile_google_periods", {
      month: period.month, kind, period_start: period.from, period_end: period.to,
      fetched_at: new Date(Date.parse(`${period.to}T12:00:00Z`) + 15 * 86400000).toISOString(),
    });
  }
  for (const [kind, page, clicks, impressions] of [
    ["search", "/produsent/testgarden-nyeier", 11, 1184],
    ["search", "/en/produsent/testgarden-nyeier", 1, 96],
    ["ai", "/produsent/testgarden-nyeier", 1, 57],
    ["search", "/produsent/testgarden-varebod", 3, 64],
    ["ai", "/produsent/testgarden-varebod", 0, 6],
    ["search", "/produsent/testgarden-nettside", 0, 4],
    ["ai", "/produsent/testgarden-nettside", 0, 2],
    ["search", "/produsent/testgarden-uteneier", 2, 71],
    ["search", "/produsent/testgarden-som-ikke-finnes", 0, 8], // leads to no profile
  ] as const) {
    insert(db, "profile_google_pages", { month: period.month, kind, page: `https://rettfrabonden.com${page}`, clicks, impressions });
  }
  for (const [n, day, assistant, count] of [[2, 2, "chatgpt", 5], [2, 40, "claude", 4], [3, 12, "chatgpt", 2], [4, 30, "claude", 1]] as const) {
    insert(db, "confirmed_assistant_opens_daily", { vertical_id: "rfb", profile_id: tid(1, n), day: periodDay(day), assistant, count });
    insert(db, "assistant_open_checks_daily", { vertical_id: "rfb", day: periodDay(day), assistant, outcome: "confirmed", count });
  }
  insert(db, "assistant_open_checks_daily", { vertical_id: "rfb", day: periodDay(25), assistant: "claude", outcome: "no_list", count: 3 });
  insert(db, "assistant_open_checks_daily", { vertical_id: "rfb", day: periodDay(41), assistant: "chatgpt", outcome: "not_listed", count: 2 });

  // Visits, «Med i AI-søk» and clicks last month, for the owners' statistics
  // page. The report does not use them.
  insert(db, "agent_view_daily", { day: lastMonthDay(8), agent_id: tid(1, 2), view_source: "direct", city: "", view_count: 9 });
  insert(db, "agent_view_daily", { day: lastMonthDay(21), agent_id: tid(1, 2), view_source: "google", city: "", view_count: 5 });
  insert(db, "agent_view_daily", { day: lastMonthDay(12), agent_id: tid(1, 3), view_source: "direct", city: "", view_count: 6 });
  insert(db, "profile_ai_deliveries", { vertical_id: "rfb", profile_id: tid(1, 2), day: lastMonthDay(9), channel: "mcp", ai_vendor: "chatgpt", count: 6 });
  insert(db, "profile_ai_deliveries", { vertical_id: "rfb", profile_id: tid(1, 2), day: lastMonthDay(19), channel: "ai_page_profile", ai_vendor: "claude", count: 3 });
  insert(db, "profile_ai_deliveries", { vertical_id: "rfb", profile_id: tid(1, 3), day: lastMonthDay(14), channel: "mcp", ai_vendor: "claude", count: 4 });
  [["phone", 1, "00:10:00"], ["website", 9, "11:00:00"], ["email", 20, "15:30:00"]].forEach(([kind, day, time], i) => {
    insert(db, "contact_clicks", { agent_id: tid(1, 2), kind, session_id: `testmiljo-rapport-${i}`, is_bot: 0, created_at: `${lastMonthDay(day as number)} ${time}` });
  });
  [["ost fra geit", 6], ["ost fra geit", 43], ["melk lillehammer", 66], ["rømme", 82]].forEach(([query, day], i) => {
    insert(db, "conversations", {
      id: `testmiljo-rapport-conv-${i}`,
      seller_agent_id: tid(1, 2),
      status: "open",
      query_text: query,
      created_at: `${periodDay(day as number)} 12:00:00`,
      updated_at: `${periodDay(day as number)} 12:00:00`,
    });
  });
  for (const domain of ["testgard-nyeier.invalid", "testgard-varebod.invalid", "testgard-nettside.invalid", "testgard-gratispost.invalid"]) {
    insert(db, "outreach_mx_provider_cache", { domain, provider: "other", checked_at: isoFromToday(0) });
  }

  // Bestillinger på «Testgården Varebod» (3), én per tilstand.
  const orderStatuses = ["pending", "confirmed", "ready", "completed", "declined", "cancelled"] as const;
  orderStatuses.forEach((status, i) => {
    const n = i + 1;
    const orderId = tid(4, n);
    const qty = 1 + (n % 3);
    const product = products[i % 3];
    const total = qty * product.price;
    const createdAt = isoFromToday(-(7 - n), 10);
    insert(db, "orders", {
      id: orderId,
      agent_id: tid(1, 3),
      buyer_ref: `testmiljo-kjoper-${n}`,
      status,
      fulfilment: "pickup",
      pickup_time: isoFromToday(n % 2 === 0 ? 3 : -1, 15),
      total_nok: total,
      confirm_token: `testmiljo-ordre-${n}`,
      created_at: createdAt,
      updated_at: createdAt,
      // T18a: one order with the badge «Bekreftet automatisk» («Mine ordrer», the order page).
      confirm_source: status === "ready" ? "auto" : null,
      cancel_reason: status === "cancelled" ? "Testkansellering (oppdiktet)" : null,
      source_client: "testmiljo",
      buyer_name: `Testkjøper ${n}`,
      buyer_email: `kjoper${n}@kunde.invalid`,
      buyer_phone: `+47 000 11 00${n}`,
      contact_consent_at: createdAt,
    });
    insert(db, "order_items", {
      id: tid(5, n),
      order_id: orderId,
      product_id: tid(3, product.n),
      name_snapshot: product.name,
      qty,
      unit_price_snapshot: product.price,
      line_total: total,
    });
  });

  // DMARC aggregate reports (dev-request 2026-11-26-innsyn-i-levering, point 1):
  // two invented reports from the last days, so GET /admin/dmarc-reports/summary
  // shows sums per day and per submitter in the test environment.
  const dmarcSeed: Array<[string, string, string, number, number, number, number, number]> = [
    // reporter_org, report_id, policy_domain, days ago, messages, dkim pass, spf pass, dmarc pass
    ["google.com", "testmiljo-dmarc-1", "rettfrabonden.com", 1, 12, 11, 10, 11],
    ["Enterprise Outlook", "testmiljo-dmarc-2", "opplevagent.no", 2, 5, 5, 4, 5],
  ];
  for (const [org, reportId, domain, ago, msgs, dkimPass, spfPass, dmarcPass] of dmarcSeed) {
    const begin = isoFromToday(-ago, 0);
    insert(db, "dmarc_aggregate_reports", {
      reporter_org: org,
      report_id: reportId,
      policy_domain: domain,
      date_begin: begin,
      date_end: new Date(Date.parse(begin) + 86399000).toISOString(),
      report_date: begin.slice(0, 10),
      record_count: 2,
      message_count: msgs,
      dkim_aligned_pass: dkimPass,
      dkim_aligned_fail: msgs - dkimPass,
      spf_aligned_pass: spfPass,
      spf_aligned_fail: msgs - spfPass,
      dmarc_pass: dmarcPass,
      dmarc_fail: msgs - dmarcPass,
      container: "gzip",
    });
  }

  // «Produsentløftet» P1-3 (A2A dev-request 2026-12-15-produsentloftet-p1-
  // loftet-og-tekstene): the banner on a profile nobody has taken over shows
  // the profile's own «Med i AI-søk» number when the profile shows public
  // counts (20 views from people or more) and has at least one AI hit.
  // «Testgården Uteneier» gets both: 37 views from people and 12 AI hits, ten
  // days ago. The other profiles without an owner («Testgården Dublett»,
  // «Testgården Låst») have neither, and show the banner without a number.
  // «Testsideriet Uteneier» on Opplevagent gets 5 AI hits (the counts for all
  // sites are in this database).
  const statsDay = isoFromToday(-10).slice(0, 10);
  insert(db, "agent_view_daily", { day: statsDay, agent_id: tid(1, 1), view_source: "direct", city: "", view_count: 37 });
  insert(db, "profile_ai_deliveries", { vertical_id: "rfb", profile_id: tid(1, 1), day: statsDay, channel: "mcp", ai_vendor: "chatgpt", count: 9 });
  insert(db, "profile_ai_deliveries", { vertical_id: "rfb", profile_id: tid(1, 1), day: statsDay, channel: "ai_page_profile", ai_vendor: "claude", count: 3 });
  insert(db, "profile_ai_deliveries", { vertical_id: "experiences", profile_id: tid(6, 1), day: statsDay, channel: "mcp", ai_vendor: "chatgpt", count: 5 });

  // Resend webhook ledger (dev-request 2026-11-29-resend-hendelsespuls): a few
  // invented events from the last days, so GET /admin/resend-webhook/summary and
  // the digest's RESEND-PULS line have something to count in the test environment.
  const resendSeed: Array<[string, string, string, number, number]> = [
    // svix_id, event_type, outcome, days ago, has_message_id
    ["testmiljo-svix-1", "email.delivered", "delivery_recorded", 0, 1],
    ["testmiljo-svix-2", "email.delivered", "delivery_recorded", 1, 1],
    ["testmiljo-svix-3", "email.bounced", "soft_bounce_logged", 1, 1],
    ["testmiljo-svix-4", "email.delivery_delayed", "event_logged", 2, 0],
  ];
  for (const [svixId, type, outcome, ago, hasMid] of resendSeed) {
    insert(db, "resend_webhook_events", {
      svix_id: svixId,
      event_type: type,
      email: "mottaker@testmiljo.invalid",
      outcome,
      received_at: isoFromToday(-ago, 6),
      has_message_id: hasMid,
    });
  }
}

// ── Opplevagent gårdssalg ───────────────────────────────────────────────
function seedExperiences(db: BetterSqlite3.Database): void {
  const providers = [
    { n: 1, navn: "Testsideriet Uteneier", slug: "testsideriet-uteneier", type: "sideri", kommune: "Ullensvang", fylke: "Vestland", lat: 60.3196, lon: 6.6530, owner: null as string | null },
    { n: 2, navn: "Testbryggeriet Stille", slug: "testbryggeriet-stille", type: "bryggeri", kommune: "Voss", fylke: "Vestland", lat: 60.6280, lon: 6.4180, owner: "eier@testbryggeriet-stille.invalid" },
    { n: 3, navn: "Testmjøderiet Travelt", slug: "testmjoderiet-travelt", type: "mjøderi", kommune: "Lier", fylke: "Buskerud", lat: 59.7860, lon: 10.2440, owner: "eier@testmjoderiet-travelt.invalid" },
    // Selvregistrering skive 5: a self-registered sole proprietorship (ENK),
    // approved and public, whose owner has not confirmed the visiting
    // address — its profile shows the poststed only, no street address,
    // postnummer or map pin (services/gardssalg-enk-address.ts). No owner
    // login, so the seeded owner list is unchanged.
    { n: 4, navn: "Testsideriet Heimeadresse", slug: "testsideriet-heimeadresse", type: "sideri", kommune: "Ulvik", fylke: "Vestland", lat: 60.5680, lon: 6.9150, owner: null as string | null, selfRegisteredEnk: true },
  ] as Array<{ n: number; navn: string; slug: string; type: string; kommune: string; fylke: string; lat: number; lon: number; owner: string | null; selfRegisteredEnk?: boolean }>;

  for (const p of providers) {
    const id = tid(6, p.n);
    insert(db, "experience_providers", {
      id,
      org_nr: `99900010${p.n}`,
      navn: p.navn,
      vertical: "experiences",
      postnummer: `570${p.n}`,
      poststed: p.kommune,
      fylke: p.fylke,
      kommune: p.kommune,
      adresse: `Testvegen ${p.n}`,
      lat: p.lat,
      lon: p.lon,
      geocode_source: "testmiljo",
      geocode_confidence: "exact",
      telefon: `+47 000 22 00${p.n}`,
      epost: `post@${p.slug}.invalid`,
      organisasjonsform: p.selfRegisteredEnk ? "ENK" : "AS",
      ...(p.selfRegisteredEnk ? { origin: "self_registered" } : {}),
      provider_type: "gardssalg",
      brreg_verified: 1,
      brreg_active: 1,
      source: "testmiljo",
      confidence: "high",
      enrichment_state: "enriched",
      verification_status: "verified",
      created_at: baseMinus(30),
      updated_at: SEED_BASE,
      slug: p.slug,
      producer_type: p.type,
      tasting_available: 1,
      visit_required: 1,
      about_text: `${p.navn} er en oppdiktet drikkeprodusent i testmiljøet.`,
      visit_text: "Besøk etter avtale. Oppdiktet tekst.",
      opening_hours_text: "Lørdager 12–16 (oppdiktet)",
      content_source: p.owner ? "claim" : "testmiljo",
      booking_live: 1,
      catalog_hidden: 0,
      claimed_at: p.owner ? baseMinus(15) : null,
    });
    if (p.owner) {
      // Owner claim row: used=1 like a clicked claim link. The token is not a
      // usable session (not the app's 64-hex shape, already expired): this
      // slice builds no login.
      insert(db, "gardssalg_claims", {
        id: tid(7, p.n),
        provider_id: id,
        email: p.owner,
        email_source: "manual",
        token: `testmiljo-claim-${p.n}`,
        used: 1,
        used_at: baseMinus(15),
        created_at: baseMinus(15),
        expires_at: baseMinus(14),
      });
      insert(db, "gardssalg_notify_address", {
        provider_id: id,
        confirmed_email: p.owner,
        confirmed_at: baseMinus(15),
        updated_at: baseMinus(15),
      });
    }
  }

  // To opplevelser (E3 slice S4: /en-sider er indekserbare bare med publisert
  // oversettelse): «Oversatt» har publisert engelsk tittel og beskrivelse,
  // «Uoversatt» har ingen. Produsent 1 har publisert engelsk about_text,
  // produsent 2 og 3 har ingen. Sees på /en/opplevelse/<slug> og
  // /en/kategori/gardssalg/produsent/<slug> bare med OPPLEVAGENT_LANG_SWITCHER_ENABLED
  // på. Bryteren står 'false' i fly.toml, så testmiljo.env kan ikke slå den på i
  // «UNDER TEST»-blokken (protokoll testmiljo.md regel 5). Å teste med den på krever
  // en ucommittet lokal endring, som føres i kjøringsloggen.
  // Økologi S6: tilbyder 1 har ingen Debio-status, så opplevelse 3 vises uten
  // ordet, og adressen i raden svarer 301 til den uten. Tilbyder 2 har samme
  // org.nr. som en Debio-godkjent produsent på Rett fra Bonden, så opplevelse 4
  // vises som den er lagret.
  const expRows: Array<{ n: number; slug: string; title: string; description: string; provider?: number }> = [
    { n: 1, slug: "testopplevelse-oversatt", title: "Testopplevelse oversatt", description: "Oppdiktet guidet tur i Hardanger med smaking av eple og sider, laget for testmiljøet." },
    { n: 2, slug: "testopplevelse-uoversatt", title: "Testopplevelse uoversatt", description: "Oppdiktet guidet tur på Voss med bryggerismaking, laget for testmiljøet." },
    { n: 3, slug: "okologisk-eplesmaking--testuten", title: "Økologisk eplesmaking", description: "Oppdiktet smaking av økologiske epler. Vi går gjennom hagen og smaker fem sorter, laget for testmiljøet." },
    { n: 4, slug: "okologisk-olsmaking--testmedd", title: "Økologisk ølsmaking", description: "Oppdiktet smaking av økologisk øl fra eget korn, laget for testmiljøet.", provider: 2 },
  ];
  for (const e of expRows) {
    insert(db, "experiences", {
      id: tid(10, e.n),
      provider_id: tid(6, e.provider ?? 1),
      provider_match_status: "matched",
      title: e.title,
      slug: e.slug,
      description: e.description,
      category: "mat_drikke",
      fylke: "Vestland",
      kommune: "Ullensvang",
      confidence: "high",
      enrichment_state: "enriched",
      verification_status: "verified",
      created_at: baseMinus(30),
      updated_at: SEED_BASE,
    });
  }
  const translations: Array<{ type: string; id: string; field: string; src: string; text: string }> = [
    { type: "experience", id: tid(10, 1), field: "title", src: expRows[0].title, text: "Test experience translated" },
    { type: "experience", id: tid(10, 1), field: "description", src: expRows[0].description, text: "Made-up guided tour in Hardanger with tastings of apples and cider, made for the test environment." },
    { type: "provider", id: tid(6, 1), field: "about_text", src: "Testsideriet Uteneier er en oppdiktet drikkeprodusent i testmiljøet.", text: "Testsideriet Uteneier is a made-up drink producer in the test environment." },
  ];
  for (const t of translations) {
    insert(db, "profile_translations", {
      platform: "opplevagent",
      entity_type: t.type,
      entity_id: t.id,
      field: t.field,
      lang: "en",
      source_text: t.src,
      source_hash: `testmiljo-${t.field}`,
      translated_text: t.text,
      status: "published",
      published_at: SEED_BASE,
    });
  }

  // Besøksforespørsler på «Testmjøderiet Travelt» (3), én per tilstand koden kjenner:
  //   status (etter besøket): reserved | confirmed_attended | no_show | cancelled
  //   pre_status (før besøket): awaiting_provider | provider_confirmed |
  //                             provider_declined | time_suggested | expired
  type BookingSpec = {
    key: string; status: string; pre: string; slotDays: number;
    extra?: Record<string, unknown>;
  };
  const bookings: BookingSpec[] = [
    { key: "venter", status: "reserved", pre: "awaiting_provider", slotDays: 7,
      extra: { respond_token_expires_at: isoFromToday(2) } },
    { key: "bekreftet-kommende", status: "reserved", pre: "provider_confirmed", slotDays: 10,
      extra: { respond_token_used_at: isoFromToday(-1) } },
    { key: "bekreftet-passert", status: "reserved", pre: "provider_confirmed", slotDays: -3,
      extra: { respond_token_used_at: isoFromToday(-10) } },
    { key: "foreslatt", status: "reserved", pre: "time_suggested", slotDays: 8,
      extra: { suggested_slot_at: slotAt(12, 14), guest_decision_token: "testmiljo-gjestesvar-foreslatt" } },
    { key: "avslatt", status: "reserved", pre: "provider_declined", slotDays: 5,
      extra: { respond_token_used_at: isoFromToday(-2) } },
    { key: "utlopt", status: "reserved", pre: "expired", slotDays: -1,
      extra: { respond_token_expires_at: isoFromToday(-4) } },
    { key: "kansellert", status: "cancelled", pre: "provider_confirmed", slotDays: 6,
      extra: { respond_token_used_at: isoFromToday(-3), cancelled_at: isoFromToday(-1), cancelled_by: "guest",
               cancel_reason: "Testkansellering (oppdiktet)", resolved_at: isoFromToday(-1), resolved_by: "gjest" } },
    { key: "mott", status: "confirmed_attended", pre: "provider_confirmed", slotDays: -6,
      extra: { respond_token_used_at: isoFromToday(-12), resolved_by: "produsent", resolved_at: isoFromToday(-5), billable: 1 } },
    { key: "ikke-mott", status: "no_show", pre: "provider_confirmed", slotDays: -8,
      extra: { respond_token_used_at: isoFromToday(-14), resolved_by: "produsent", resolved_at: isoFromToday(-7), billable: 0 } },
  ];
  bookings.forEach((b, i) => {
    const n = i + 1;
    insert(db, "gardssalg_bookings", {
      booking_id: tid(8, n),
      provider_id: tid(6, 3),
      slot_at: slotAt(b.slotDays),
      party_size: 1 + (n % 4),
      guest_name: `Testgjest ${n}`,
      guest_email: `gjest${n}@gjest.invalid`,
      guest_phone: `+47 000 33 00${n}`,
      booking_ref: `GARD-TESTMILJO-${n.toString().padStart(2, "0")}`,
      confirm_token: `testmiljo-bekreft-${b.key}`,
      source: "opplevagent",
      status: b.status,
      pre_status: b.pre,
      respond_token: `testmiljo-svar-${b.key}`,
      respond_token_expires_at: isoFromToday(b.slotDays),
      guest_status_token: `testmiljo-status-${b.key}`,
      notes: `Oppdiktet forespørsel (${b.key})`,
      created_at: isoFromToday(Math.min(b.slotDays, 0) - 3),
      notify_sent_at: isoFromToday(Math.min(b.slotDays, 0) - 3),
      source_client: "testmiljo",
      guest_lang: "no",
      ...b.extra,
    });
  });
}

// ── Forespørsler og tips («Produsentløftet» P4) ─────────────────────────
// The queue behind «Vi lager profilen for deg» and «Tips oss»: one request
// that has waited longer than three working days (so the queue page and the
// morning report show a row over the limit), one fresh tip, one request on
// Opplevagent, and one closed row (its reply address is gone, as after a
// real closing). Read at /testmiljo/foresporsler.
function seedProfileRequests(db: BetterSqlite3.Database): void {
  const rows: Array<Record<string, unknown>> = [
    { id: tid(9, 1), platform: "rfb", kind: "lag_profil", name: "Testgården Ventetid", place: "Lom", link_or_phone: "ventetid.testmiljo.invalid", reply_email: "eier@ventetid.testmiljo.invalid", status: "open", created_at: isoFromToday(-8, 9) },
    { id: tid(9, 2), platform: "rfb", kind: "tips", name: "Testgården Tipset", place: "Skjåk", link_or_phone: null, reply_email: null, status: "open", created_at: isoFromToday(-1, 10) },
    { id: tid(9, 3), platform: "opplevagent", kind: "lag_profil", name: "Testopplevelser Ventetid", place: "Vågå", link_or_phone: "+47 400 00 000", reply_email: "eier@testopplevelser.testmiljo.invalid", status: "open", created_at: isoFromToday(-2, 11) },
    { id: tid(9, 4), platform: "rfb", kind: "lag_profil", name: "Testgården Lukket", place: "Lom", link_or_phone: "lukket.testmiljo.invalid", reply_email: null, status: "closed", outcome: "already_listed", note: "Sto oppført fra før", closed_at: isoFromToday(-3, 14), created_at: isoFromToday(-6, 9) },
  ];
  for (const row of rows) insert(db, "profile_requests", row);
}

// ── Finn-tannlege ───────────────────────────────────────────────────────
function seedDental(db: BetterSqlite3.Database): void {
  const clinics = [
    { n: 1, navn: "Testklinikken Sentrum Tannlegesenter", poststed: "Oslo", postnummer: "0150", fylke: "Oslo", lat: 59.9127, lng: 10.7461, acute: 1, helfo: "yes" },
    { n: 2, navn: "Testtannlegene Bryggen", poststed: "Bergen", postnummer: "5003", fylke: "Vestland", lat: 60.3971, lng: 5.3245, acute: 0, helfo: "partial" },
    { n: 3, navn: "Testsmil Tannklinikk", poststed: "Trondheim", postnummer: "7011", fylke: "Trøndelag", lat: 63.4305, lng: 10.3951, acute: 0, helfo: "no" },
    { n: 4, navn: "Testtann Kjeveortopedi", poststed: "Stavanger", postnummer: "4006", fylke: "Rogaland", lat: 58.9700, lng: 5.7331, acute: 0, helfo: "unknown" },
  ];
  for (const c of clinics) {
    const slug = `testklinikk-${c.n}`;
    insert(db, "dental_agents", {
      id: tid(9, c.n),
      org_nr: `99900020${c.n}`,
      navn: c.navn,
      vertical: "dental",
      postnummer: c.postnummer,
      poststed: c.poststed,
      fylke: c.fylke,
      adresse: `Testgata ${c.n}`,
      telefon: `+47 000 44 00${c.n}`,
      epost: `post@${slug}.invalid`,
      organisasjonsform: "AS",
      naeringskode: "86.230",
      treatments: ["undersokelse", "fylling", "tannrens"],
      helfo_agreement: c.helfo,
      languages_spoken: ["no", "en"],
      acute_vakt: c.acute,
      enrichment_state: "enriched",
      verification_status: "verified",
      last_verified_at: SEED_BASE,
      created_at: baseMinus(30),
      updated_at: SEED_BASE,
      lat: c.lat,
      lng: c.lng,
      geocode_source: "testmiljo",
      geocode_confidence: "exact",
      om_oss: `${c.navn} er en oppdiktet klinikk i testmiljøet.`,
    });
  }
}

// ── Orchestration ───────────────────────────────────────────────────────
export interface SeedSummary {
  paths: SeedPaths;
  /** table → row count, per database */
  counts: Record<keyof SeedPaths, Record<string, number>>;
}

export function countRows(db: BetterSqlite3.Database): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  const out: Record<string, number> = {};
  for (const { name } of tables) {
    try {
      out[name] = (db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get() as { c: number }).c;
    } catch {
      // virtual-table shadow tables etc. — skip unreadable ones
    }
  }
  return out;
}

export function seedTestmiljo(target: SeedPaths): SeedSummary {
  const reason = refuseReason();
  if (reason) throw new Error(reason);
  const paths: SeedPaths = {
    rfb: assertInsideTestmiljo(target.rfb),
    dental: assertInsideTestmiljo(target.dental),
    experiences: assertInsideTestmiljo(target.experiences),
  };

  // The app's own schema-init code. Required lazily so the refusal above
  // happens before any app module loads.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { __initSchemaForTesting } = require("../../src/database/init") as typeof import("../../src/database/init");
  const { initDentalSchema } = require("../../src/database/init-dental") as typeof import("../../src/database/init-dental");
  const { initExperiencesSchema } = require("../../src/database/init-experiences") as typeof import("../../src/database/init-experiences");
  /* eslint-enable @typescript-eslint/no-var-requires */

  const counts = {} as SeedSummary["counts"];
  const steps: Array<[keyof SeedPaths, (db: BetterSqlite3.Database) => void, (db: BetterSqlite3.Database) => void]> = [
    ["rfb", __initSchemaForTesting, (db) => { seedRfb(db); seedProfileRequests(db); }],
    ["dental", initDentalSchema, seedDental],
    ["experiences", initExperiencesSchema, seedExperiences],
  ];
  for (const [key, initSchema, seed] of steps) {
    const db = openFresh(paths[key]);
    try {
      initSchema(db);
      db.transaction(() => seed(db))();
      counts[key] = countRows(db);
    } finally {
      db.close();
    }
  }
  return { paths, counts };
}

function parseArgs(argv: string[]): SeedPaths {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const paths = defaultPaths(get("--dir") ?? DEFAULT_DIR);
  return {
    rfb: get("--rfb") ?? paths.rfb,
    dental: get("--dental") ?? paths.dental,
    experiences: get("--experiences") ?? paths.experiences,
  };
}

if (require.main === module) {
  const reason = refuseReason();
  if (reason) {
    console.error(`[testmiljo:seed] AVBRYTER: ${reason}`);
    process.exit(2);
  }
  try {
    const started = Date.now();
    const { paths, counts } = seedTestmiljo(parseArgs(process.argv.slice(2)));
    const nonEmpty = (c: Record<string, number>) =>
      Object.entries(c).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(", ");
    console.log(`[testmiljo:seed] ferdig på ${Date.now() - started} ms`);
    for (const key of Object.keys(paths) as Array<keyof SeedPaths>) {
      console.log(`  ${key}: ${paths[key]}\n    ${nonEmpty(counts[key])}`);
    }
    // Machine-readable last line, read by the tests.
    console.log("TESTMILJO_COUNTS " + JSON.stringify(counts));
  } catch (err) {
    console.error(`[testmiljo:seed] AVBRYTER: ${(err as Error).message}`);
    process.exit(2);
  }
}
