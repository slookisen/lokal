// Where a place in Norway is on the map. The land lies along one axis: `u` runs north along the country and `v`
// across it, both in kilometres, from an equidistant projection centred on 64.9° N 15° E and turned by THETA.
// The numbers belong to the height map (data/LES-MEG.md) and change only together with it.
const THETA = 0.9582014915168883;
const LAT0 = (64.9 * Math.PI) / 180;
const LNG0 = (15 * Math.PI) / 180;
const EARTH_KM = 6371;

/** The area the height map covers, in kilometres. */
export const AREA = { u0: -973.5057230855766, u1: 999.767608056186, v0: -317.677796527782, v1: 366.5794519333963 };

/** Metres above sea to units in the scene, where 1 unit is 100 km: heights are exaggerated 4.4 times. */
export const HEIGHT_SCALE = 4.4 / 1000 / 100;

export function toPlane(lat, lng) {
  const la = (lat * Math.PI) / 180;
  const d = (lng * Math.PI) / 180 - LNG0;
  const cos = Math.sin(LAT0) * Math.sin(la) + Math.cos(LAT0) * Math.cos(la) * Math.cos(d);
  const c = Math.acos(Math.min(1, Math.max(-1, cos)));
  const k = c < 1e-9 ? 1 : c / Math.sin(c);
  const x = EARTH_KM * k * Math.cos(la) * Math.sin(d);
  const y = EARTH_KM * k * (Math.cos(LAT0) * Math.sin(la) - Math.sin(LAT0) * Math.cos(la) * Math.cos(d));
  return { u: x * Math.cos(THETA) + y * Math.sin(THETA), v: y * Math.cos(THETA) - x * Math.sin(THETA) };
}

/** The other way: where on the earth a point of the plane is, [lat, lng]. */
export function fromPlane(u, v) {
  const x = u * Math.cos(THETA) - v * Math.sin(THETA);
  const y = u * Math.sin(THETA) + v * Math.cos(THETA);
  const far = Math.hypot(x, y);
  if (far < 1e-9) return [(LAT0 * 180) / Math.PI, (LNG0 * 180) / Math.PI];
  const c = far / EARTH_KM;
  const la = Math.asin(Math.cos(c) * Math.sin(LAT0) + (y * Math.sin(c) * Math.cos(LAT0)) / far);
  const lng = LNG0 + Math.atan2(x * Math.sin(c), far * Math.cos(LAT0) * Math.cos(c) - y * Math.sin(LAT0) * Math.sin(c));
  return [(la * 180) / Math.PI, (lng * 180) / Math.PI];
}

/** Column and row in the maps, 0-1; outside that range the place is off the map (Svalbard, for one). */
export function toMap(u, v) {
  return { x: (u - AREA.u0) / (AREA.u1 - AREA.u0), y: (AREA.v1 - v) / (AREA.v1 - AREA.v0) };
}

/** The scene's axes: x across the land, y up, -z north. */
export function toScene(u, v, metres = 0) {
  return [-v / 100, metres * HEIGHT_SCALE, -u / 100];
}
