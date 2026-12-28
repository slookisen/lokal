#!/usr/bin/env node
// Builds src/data/stedspunkt-2026.json: where people live in each poststed and
// kommune, read by src/services/norway-place-points.ts.
//
// A2A dev-request 2026-12-23-rfb-stedsoppslag-velger-feil-by-ved-like-navn.
//
// Source: Kartverket's open address register (Matrikkelen, adresser), one read
// of ws.geonorge.no/adresser/v1/sok per postnummer in
// src/data/postnummer-kommune-2026.json. Licence CC BY 4.0. Only positions and
// counts are kept, never an address.
//
//   postnummer  the median of its addresses (the first 1 000)
//   poststed    the postnummer of the name that is closest to all the others,
//               weighted by addresses, so the point is always at one of them
//   kommune     the same over all postnumre of the kommune
//   radiusKm    20, 25 or 30: the smallest that reaches MIN_ADDRESSES
//               addresses, so a search is wider where people live far apart
//   addresses   how many the poststed or kommune has: which of two places with
//               the same name most people mean
//
// Refresh with the postnummer file (yearly): node scripts/build-stedspunkt.mjs
// (about 30 seconds, 3 400 reads).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "data");
const RADII = [20, 25, 30];
const MIN_ADDRESSES = 20_000;
const PARALLEL = 12;

const rows = JSON.parse(fs.readFileSync(path.join(DATA, "postnummer-kommune-2026.json"), "utf8")).rows;
const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
const km = (a, b) => Math.hypot((a.lat - b.lat) * 111.2, (a.lng - b.lng) * 111.2 * Math.cos((a.lat * Math.PI) / 180));
const round = (n) => Math.round(n * 1e4) / 1e4;

async function centreOf(row) {
  const url = `https://ws.geonorge.no/adresser/v1/sok?postnummer=${row.postnummer}&treffPerSide=1000&utkoordsys=4258` +
    "&filtrer=metadata.totaltAntallTreff,adresser.representasjonspunkt";
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const points = (body.adresser ?? []).map((a) => a.representasjonspunkt).filter(Boolean);
      if (points.length === 0) return null;
      return { ...row, addresses: body.metadata.totaltAntallTreff, lat: median(points.map((p) => p.lat)), lng: median(points.map((p) => p.lon)) };
    } catch (err) {
      if (attempt === 4) throw new Error(`postnummer ${row.postnummer}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
}

const centres = [];
let next = 0;
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  while (next < rows.length) {
    const c = await centreOf(rows[next++]);
    if (c) centres.push(c);
  }
}));
centres.sort((a, b) => a.postnummer.localeCompare(b.postnummer));

const middle = (group) => {
  let best = null;
  for (const c of group) {
    const sum = group.reduce((s, o) => s + km(c, o) * o.addresses, 0);
    if (!best || sum < best.sum) best = { c, sum };
  }
  return best.c;
};
const radiusAround = (c) =>
  RADII.find((r) => centres.reduce((s, o) => s + (km(c, o) <= r ? o.addresses : 0), 0) >= MIN_ADDRESSES) ?? RADII[RADII.length - 1];
const pointsBy = (keyOf) => {
  const groups = new Map();
  for (const c of centres) groups.set(keyOf(c), [...(groups.get(keyOf(c)) ?? []), c]);
  return [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, group]) => {
    const c = middle(group);
    return [key, round(c.lat), round(c.lng), radiusAround(c), group.reduce((s, o) => s + o.addresses, 0)];
  });
};

const out = {
  meta: {
    source: "Kartverket, adresser fra Matrikkelen (ws.geonorge.no/adresser/v1)",
    license: "CC BY 4.0 - Inneholder data under norsk lisens CC BY 4.0 fra Kartverket",
    fetched_at: new Date().toISOString().slice(0, 10),
    built_by: "scripts/build-stedspunkt.mjs",
    columns: "name or kommunenummer, lat, lng, radiusKm, addresses",
  },
  poststeder: pointsBy((c) => c.poststed),
  kommuner: pointsBy((c) => c.kommunenummer),
};
const line = (r) => `    ${JSON.stringify(r)}`;
fs.writeFileSync(path.join(DATA, "stedspunkt-2026.json"),
  `{\n  "meta": ${JSON.stringify(out.meta, null, 4).replace(/\n}/, "\n  }")},\n  "poststeder": [\n${out.poststeder.map(line).join(",\n")}\n  ],\n  "kommuner": [\n${out.kommuner.map(line).join(",\n")}\n  ]\n}\n`);
console.log(`${out.poststeder.length} poststeder and ${out.kommuner.length} kommuner from ${centres.length} of ${rows.length} postnumre`);
