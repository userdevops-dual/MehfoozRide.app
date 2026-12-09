// services/geo.js — place search, reverse geocoding and road routing.
// Default providers: Nominatim (search) + OSRM (routing), both OpenStreetMap-based
// and free. Swap the URLs in config/appConfig.js (GEOCODER_URL / ROUTING_URL).
//
// Usage-policy safeguards for the public Nominatim server:
//   • at most 1 request per second (requests are queued)
//   • identifying User-Agent
//   • results cached, so repeated searches don't hit the server again
const config = require("../config/appConfig");
const { haversine } = require("../utils/routeDeviation");
const placesIndex = require("./placesIndex");

const geo = config.geo;

// ── Small TTL cache ──────────────────────────────────────────────────────────
const cache = new Map();
const MAX_CACHE = 500;
const cached = async (key, fn) => {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await fn();
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, { value, expires: Date.now() + geo.cacheMinutes * 60 * 1000 });
  return value;
};

// ── 1 request / second queue for the geocoder ────────────────────────────────
let lastGeocoderCall = Promise.resolve();
const throttled = (fn) => {
  const run = lastGeocoderCall.then(fn);
  lastGeocoderCall = run.catch(() => {}).then(() => new Promise(r => setTimeout(r, 1100)));
  return run;
};

class GeoError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

const getJson = async (url) => {
  let res;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": geo.userAgent, "Accept-Language": "en" },
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw new GeoError("The map service could not be reached. Check the internet connection.", 503);
  }
  if (!res.ok) throw new GeoError(`The map service returned an error (${res.status}).`, 502);
  return res.json();
};

const round = (n, d = 5) => Math.round(n * 10 ** d) / 10 ** d;

// Shorter, readable label from a Nominatim result
const shortName = (r) => {
  const a = r.address || {};
  const first = r.name || a.road || a.neighbourhood || a.suburb || r.display_name?.split(",")[0];
  const area = a.suburb || a.neighbourhood || a.city_district || a.town || a.city;
  return [first, area && area !== first ? area : null].filter(Boolean).join(", ");
};

// City for display: OSM puts parts of Lahore in "Lahore Cantt" (an administrative
// area), which confused passengers in Gulberg — show the city name instead.
const cityOf = (a) => (a.city || a.town || a.county || "").replace(/\s*cant(t|onment)?\.?\s*$/i, "").replace(/^district\s+/i, "").trim();

// Readable address: "house road, neighbourhood, suburb, city" without the long tail
// (tehsil, division, province, postcode, country) of the raw OSM display name.
const shortAddress = (r) => {
  const a = r.address || {};
  const road = [a.house_number, a.road].filter(Boolean).join(" ");
  const parts = [r.name, road, a.neighbourhood, a.suburb, cityOf(a)].filter(Boolean);
  const unique = parts.filter((p, i) => parts.findIndex(q => q.toLowerCase() === p.toLowerCase()) === i);
  return unique.length >= 2 ? unique.join(", ") : r.display_name;
};

const toPlace = (r) => ({
  id:      String(r.place_id),
  name:    shortName(r) || r.display_name,
  address: shortAddress(r),
  lat:     round(Number(r.lat)),
  lng:     round(Number(r.lon)),
});

// Label for the passenger's own position: the street if it has a name, otherwise the
// area first ("Gulberg (Walton Field)") — the area is what people recognise.
const positionName = (r) => {
  const a = r.address || {};
  const area = a.suburb || a.city_district || a.neighbourhood || cityOf(a);
  const road = [a.house_number, a.road].filter(Boolean).join(" ");
  if (r.name && r.category !== "highway") return [r.name, area].filter(Boolean).join(", ");
  if (road) return [road, area].filter(Boolean).join(", ");
  const sub = a.neighbourhood && a.neighbourhood !== area ? ` (${a.neighbourhood})` : "";
  return area ? `${area}${sub}` : shortName(r);
};

// ── Search places (biased towards `near`, limited to Pakistan) ───────────────
// One Nominatim query. bounded → only results inside the ~60 km box around `near`.
const searchOnce = (q, near, bounded) => {
  const box = 0.6;
  const params = new URLSearchParams({
    q, format: "jsonv2", addressdetails: "1", limit: "8",
    countrycodes: geo.countryCodes,
    viewbox: [near.lng - box, near.lat + box, near.lng + box, near.lat - box].join(","),
    bounded: bounded ? "1" : "0",
  });
  const key = `s:${bounded ? 1 : 0}:${q.toLowerCase()}:${round(near.lat, 1)}:${round(near.lng, 1)}`;
  return cached(key, () => throttled(async () => {
    const results = await getJson(`${geo.geocoderUrl}/search?${params}`);
    const places = [];
    for (const p of results.map(toPlace)) {
      // Same name within 500 m (e.g. a market's building + its car park) → keep one
      const dup = places.some(o => o.name === p.name && haversine(o.lat, o.lng, p.lat, p.lng) < 0.5);
      if (!dup) places.push({ ...p, distanceKm: Math.round(haversine(near.lat, near.lng, p.lat, p.lng) * 10) / 10 });
    }
    return places.sort((a, b) => a.distanceKm - b.distanceKm);
  }));
};

// House / plot numbers ("82-G", "House 12", "Plot # 5") are not in OpenStreetMap for
// most Pakistani streets, so a full address often finds nothing. Removing them
// still finds the block / area, which the passenger can then fine-tune on the map.
const withoutHouseNumber = (q) => q
  .replace(/\b(house|h\.?\s?no|plot|flat|shop|office|street|st)\s*(no\.?|#)?\s*\d+\s*[a-z]?\b/gi, " ")
  .replace(/^\s*#?\d+\s*[-\/]?\s*[a-z]?\b[\s,]*/i, " ")
  .replace(/\s{2,}/g, " ").replace(/^[\s,]+|[\s,]+$/g, "");

// Results further than this from the passenger are not useful for a city ride
const MAX_RESULT_KM = 80;

// Nominatim, trying in order until something is found:
//   1. the text as typed, near the passenger (same city)
//   2. with the city name added ("Liberty" → "Liberty, Lahore")
//   3. without the house number (area match, marked approximate)
const nominatimSearch = async (q, near) => {
  const city = geo.cityName;
  const hasCity = new RegExp(`\\b${city}\\b`, "i").test(q);
  const stripped = withoutHouseNumber(q);
  const attempts = [
    { q, bounded: true },
    !hasCity && { q: `${q}, ${city}`, bounded: true },
    stripped.length >= 3 && stripped.toLowerCase() !== q.toLowerCase() && { q: stripped, bounded: true, approximate: true },
  ].filter(Boolean);
  for (const a of attempts) {
    const places = (await searchOnce(a.q, near, a.bounded)).filter(p => p.distanceKm <= MAX_RESULT_KM);
    if (places.length) return a.approximate ? places.map(p => ({ ...p, approximate: true })) : places;
  }
  return [];
};

// Place search = Nominatim (exact names, full OSM database) + the local Lahore index
// (spelling mistakes, short names). Exact Nominatim hits come first; strong local
// matches are added below them; if Nominatim finds nothing, the local index answers.
exports.search = async (query, near = geo.defaultCenter) => {
  const q = String(query || "").trim().replace(/\s+/g, " ");
  if (q.length < 3) throw new GeoError("Type at least 3 characters to search.", 400);

  const local = placesIndex.search(q, near, { limit: 8, minScore: 0.8 });
  let online = [];
  try { online = await nominatimSearch(q, near); }
  catch (e) { if (!local.length) throw e; }              // offline geocoder → local index still answers

  const strongLocal = local.filter(l => l.score >= (online.length ? 0.9 : 0.8));
  const merged = [...online];
  for (const l of strongLocal) {
    const dup = merged.some(o => haversine(o.lat, o.lng, l.lat, l.lng) < 0.4 ||
      placesIndex.normalize(o.name).startsWith(placesIndex.normalize(l.name.split(",")[0])) && haversine(o.lat, o.lng, l.lat, l.lng) < 2);
    if (!dup) merged.push({ id: l.id, name: l.name, address: l.address, lat: l.lat, lng: l.lng, distanceKm: l.distanceKm });
  }
  // When the typed text was misspelt, Nominatim's (approximate) area match should
  // not hide the place she meant: put a near-exact local match first.
  if (online[0]?.approximate && strongLocal[0]?.score >= 0.9) {
    const i = merged.findIndex(m => m.id === strongLocal[0].id);
    if (i > 0) merged.unshift(...merged.splice(i, 1));
  }
  // Best name match first (so "emporium" shows Emporium Mall before a shop inside it),
  // then the nearest. Scores are grouped in steps of 0.05 so small differences
  // don't push a much closer place down.
  const rel = (p) => Math.round(placesIndex.relevance(q, p.name.split(",")[0]) * 20) / 20;
  return merged
    .map((p, i) => ({ p, i, r: rel(p) }))
    .sort((a, b) => b.r - a.r || a.p.distanceKm - b.p.distanceKm || a.i - b.i)
    .slice(0, 8).map(x => x.p);
};

// ── Address for a coordinate ─────────────────────────────────────────────────
exports.reverse = async (lat, lng) => {
  const params = new URLSearchParams({ lat, lon: lng, format: "jsonv2", addressdetails: "1", zoom: "18" });
  return cached(`r:${round(lat, 4)}:${round(lng, 4)}`, () => throttled(async () => {
    const r = await getJson(`${geo.geocoderUrl}/reverse?${params}`);
    if (r.error) return { name: "Pinned location", address: `${round(lat)}, ${round(lng)}`, lat, lng };
    return { ...toPlace(r), name: positionName(r), lat: round(lat), lng: round(lng) };
  }));
};

// ── Road routes (with alternatives) between two points ───────────────────────
// Returns [{ index, distanceKm, durationMin, coordinates: [[lat, lng], ...], summary }]
const toRoute = (r) => ({
  distanceKm:  Math.round(r.distance / 100) / 10,
  durationMin: Math.max(1, Math.round(r.duration / 60)),
  // a route through a via point has two legs — name both roads
  summary:     [...new Set((r.legs || []).flatMap(l => String(l.summary || "").split(", ")).filter(Boolean))].slice(0, 2).join(", "),
  // GeoJSON is [lng, lat] — return [lat, lng] for the app
  coordinates: r.geometry.coordinates.map(([lng, lat]) => [round(lat), round(lng)]),
});

// Share of route a's points lying within ~60 m of route b
const overlap = (a, b) => {
  const step = Math.max(1, Math.floor(a.coordinates.length / 60));
  let near = 0, n = 0;
  for (let i = 0; i < a.coordinates.length; i += step) {
    const [la, ln] = a.coordinates[i];
    n++;
    if (b.coordinates.some(([lb, nb]) => haversine(la, ln, lb, nb) < 0.06)) near++;
  }
  return n ? near / n : 1;
};

const MAX_CHOICES = 3;
// The public routing server often returns a single route. For the passenger's
// choice we look for more real road routes by asking for the route through a
// point to the left and to the right of the straight line, halfway along. A
// candidate is kept only if it is clearly different (≤ 70 % shared with the
// others) and not much longer (≤ 1.5 × the fastest).
const moreChoices = async (from, to, found) => {
  const km = haversine(from.lat, from.lng, to.lat, to.lng);
  if (km < 1.5 || found.length >= MAX_CHOICES) return found;
  const mid = { lat: (from.lat + to.lat) / 2, lng: (from.lng + to.lng) / 2 };
  const cos = Math.cos((mid.lat * Math.PI) / 180);
  // unit vector perpendicular to the trip, in degrees (lng scaled by cos(lat))
  const dx = (to.lng - from.lng) * cos, dy = to.lat - from.lat, len = Math.hypot(dx, dy) || 1;
  const off = Math.min(3, Math.max(0.5, km * 0.22)) / 111;   // 0.5–3 km sideways
  const vias = [1, -1].map(side => ({ lat: mid.lat + side * (dx / len) * off, lng: mid.lng - side * (dy / len) * off / cos }));
  // steps=true: the routing server names the main roads only when steps are requested
  const params = new URLSearchParams({ alternatives: "false", overview: "full", geometries: "geojson", steps: "true" });
  const fastest = found[0];
  for (const v of vias) {
    if (found.length >= MAX_CHOICES) break;
    try {
      const data = await throttled(() => getJson(`${geo.routingUrl}/route/v1/driving/${from.lng},${from.lat};${v.lng},${v.lat};${to.lng},${to.lat}?${params}`));
      const r = data.routes?.[0];
      if (data.code !== "Ok" || !r) continue;
      const cand = toRoute(r);
      if (cand.distanceKm > fastest.distanceKm * 1.5) continue;
      if (found.some(f => overlap(cand, f) > 0.7 || overlap(f, cand) > 0.7)) continue;
      found.push(cand);
    } catch { /* that side has no sensible road — skip it */ }
  }
  return found;
};

// choices: true → up to 3 distinct routes for the passenger to pick from (booking);
// otherwise just what the routing server returns (ETAs, safe-point routes).
exports.routes = async (from, to, { choices = false } = {}) => {
  const coords = `${from.lng},${from.lat};${to.lng},${to.lat}`;
  const params = new URLSearchParams({
    alternatives: String(geo.maxAlternatives), overview: "full", geometries: "geojson", steps: choices ? "true" : "false",
  });
  const key = `rt:${choices ? "c:" : ""}${round(from.lat, 4)},${round(from.lng, 4)}>${round(to.lat, 4)},${round(to.lng, 4)}`;
  return cached(key, async () => {
    const data = await getJson(`${geo.routingUrl}/route/v1/driving/${coords}?${params}`);
    if (data.code !== "Ok" || !data.routes?.length) {
      throw new GeoError(data.code === "NoRoute" ? "No road route was found between these places." : "Route could not be calculated.", 422);
    }
    let list = data.routes.slice(0, geo.maxAlternatives).map(toRoute);
    if (choices) list = await moreChoices(from, to, list);
    // fastest first, numbered in that order (Route 1, Route 2, …)
    return list.sort((a, b) => a.durationMin - b.durationMin || a.distanceKm - b.distanceKm).map((r, index) => ({ index, ...r }));
  });
};

// ── Turn-by-turn navigation for the driver ───────────────────────────────────
// One road route with step instructions built from OSRM's maneuvers.
const TURN = {
  left: "Turn left", right: "Turn right", "slight left": "Keep slightly left", "slight right": "Keep slightly right",
  "sharp left": "Turn sharp left", "sharp right": "Turn sharp right", straight: "Continue straight", uturn: "Make a U-turn",
};
const instructionOf = (st) => {
  const m = st.maneuver || {};
  const road = st.name ? ` onto ${st.name}` : "";
  switch (m.type) {
    case "depart":     return `Head out${st.name ? ` on ${st.name}` : ""}`;
    case "arrive":     return "You have arrived";
    case "roundabout":
    case "rotary":     return `At the roundabout take exit ${m.exit || 1}${road}`;
    case "merge":      return `Merge${road}`;
    case "on ramp":    return `Take the ramp${road}`;
    case "off ramp":   return `Take the exit${road}`;
    case "fork":       return `At the fork keep ${(m.modifier || "").includes("left") ? "left" : "right"}${road}`;
    case "end of road":return `At the end of the road ${(TURN[m.modifier] || "turn").toLowerCase()}${road}`;
    case "continue":
    case "new name":   return `Continue${road || " straight"}`;
    default:           return `${TURN[m.modifier] || "Continue"}${road}`;
  }
};

exports.navigate = async (from, to, via = []) => {
  // via: points the route must pass through (the passenger's chosen route)
  const coords = [from, ...via, to].map(p => `${p.lng},${p.lat}`).join(";");
  const params = new URLSearchParams({ alternatives: "false", overview: "full", geometries: "geojson", steps: "true" });
  const key = `nav:${[from, ...via, to].map(p => `${round(p.lat, 4)},${round(p.lng, 4)}`).join(">")}`;
  return cached(key, async () => {
    const data = await getJson(`${geo.routingUrl}/route/v1/driving/${coords}?${params}`);
    const r = data.routes?.[0];
    if (data.code !== "Ok" || !r) throw new GeoError("Route could not be calculated.", 422);
    const legs = r.legs || [];
    const steps = legs.flatMap((leg, li) => (leg.steps || []).filter(st =>
        // a via point is not a stop: drop its "arrive" and the next leg's "depart"
        !(st.maneuver?.type === "arrive" && li < legs.length - 1) && !(st.maneuver?.type === "depart" && li > 0)))
      .filter(st => st.distance > 0 || st.maneuver?.type === "arrive")
      .map(st => ({
        instruction: instructionOf(st),
        distanceM:   Math.round(st.distance),
        durationMin: Math.round((st.duration / 60) * 10) / 10,
        at:          st.maneuver?.location ? [round(st.maneuver.location[1]), round(st.maneuver.location[0])] : null,
      }));
    return {
      distanceKm:  Math.round(r.distance / 100) / 10,
      durationMin: Math.max(1, Math.round(r.duration / 60)),
      coordinates: r.geometry.coordinates.map(([lng, lat]) => [round(lat), round(lng)]),
      steps,
    };
  });
};

// ── Directions ALONG a given route (the passenger's chosen one) ──────────────
// OSRM "match" snaps the route's own points to the roads and returns
// turn-by-turn steps that follow exactly that path (asking for a route through
// many via points instead can add loops around blocks). If the driver is away
// from the route, a normal route first brings her back to it.
const stepsOf = (legs) => legs.flatMap((leg, li) => (leg.steps || []).filter(st =>
    !(st.maneuver?.type === "arrive" && li < legs.length - 1) && !(st.maneuver?.type === "depart" && li > 0)))
  .filter(st => st.distance > 0 || st.maneuver?.type === "arrive")
  .map(st => ({
    instruction: instructionOf(st),
    distanceM:   Math.round(st.distance),
    durationMin: Math.round((st.duration / 60) * 10) / 10,
    at:          st.maneuver?.location ? [round(st.maneuver.location[1]), round(st.maneuver.location[0])] : null,
  }));

// Whole chosen route → road-snapped line + steps (once per route, cached).
// The public server matches at most ~10 points per request, so the route is
// sampled every ~250 m and matched in overlapping pieces of 10 points.
const MATCH_POINTS = 10;
const alongWhole = (line) => {
  const key = `alongw:${line.length}:${line.slice(0, 1).concat(line.slice(-1), [line[Math.floor(line.length / 2)]]).map(p => `${round(p[1], 5)},${round(p[0], 5)}`).join(">")}`;
  return cached(key, async () => {
    // sample by distance, always keeping the first and last point
    const pts = [line[0]];
    let acc = 0;
    for (let k = 1; k < line.length; k++) {
      acc += haversine(line[k - 1][1], line[k - 1][0], line[k][1], line[k][0]);
      if (acc >= 0.25 || k === line.length - 1) { pts.push(line[k]); acc = 0; }
    }
    const chunks = [];
    for (let k = 0; k < pts.length - 1; k += MATCH_POINTS - 1) chunks.push(pts.slice(k, k + MATCH_POINTS));
    const coords = [], steps = [];
    let distanceKm = 0, durationMin = 0;
    for (let c = 0; c < chunks.length; c++) {
      const ch = chunks[c];
      if (ch.length < 2) continue;
      // built by hand: the routing server rejects an encoded ";" (%3B)
      const q = `steps=true&geometries=geojson&overview=full&radiuses=${ch.map(() => "30").join(";")}`;
      const data = await throttled(() => getJson(`${geo.routingUrl}/match/v1/driving/${ch.map(p => `${p[0]},${p[1]}`).join(";")}?${q}`));
      const m = data.matchings?.[0];
      if (data.code !== "Ok" || !m || data.matchings.length > 1) throw new GeoError("Route could not be followed.", 422);
      const g = m.geometry.coordinates.map(([lng, lat]) => [round(lat), round(lng)]);
      coords.push(...(c === 0 ? g : g.slice(1)));
      let st = stepsOf(m.legs || []);
      if (c > 0) st = st.filter(x => !/^Head out/.test(x.instruction));
      if (c < chunks.length - 1) st = st.filter(x => x.instruction !== "You have arrived");
      steps.push(...st);
      distanceKm += m.distance / 1000; durationMin += m.duration / 60;
    }
    // where each step happens along the line (index of the nearest point)
    for (const st of steps) {
      if (!st.at) { st.idx = coords.length - 1; continue; }
      let b = 0, bd = Infinity;
      coords.forEach(([la, ln], k) => { const d = (la - st.at[0]) ** 2 + (ln - st.at[1]) ** 2; if (d < bd) { bd = d; b = k; } });
      st.idx = b;
    }
    // drop consecutive duplicates created at piece boundaries ("Continue" twice)
    const clean = steps.filter((st, k) => !(k > 0 && st.instruction === steps[k - 1].instruction && st.idx - steps[k - 1].idx < 3));
    return { coords, steps: clean, distanceKm, durationMin };
  });
};

// line: [[lng, lat], ...] the chosen route; from: { lat, lng } the car
exports.navigateAlong = async (from, line) => {
  const whole = await alongWhole(line);
  const c = whole.coords;
  // nearest point of the (snapped) route to the car
  let near = 0, nearKm = Infinity;
  c.forEach(([la, ln], k) => { const d = haversine(from.lat, from.lng, la, ln); if (d < nearKm) { nearKm = d; near = k; } });
  const offRoute = nearKm > 0.08;
  // rejoin a little ahead so she is not sent backwards
  const start = Math.min(c.length - 1, near + (offRoute ? 2 : 0));
  const rest = c.slice(start);
  const legKm = (a, b) => { let k = 0; for (let x = a + 1; x <= b; x++) k += haversine(c[x - 1][0], c[x - 1][1], c[x][0], c[x][1]); return k; };
  const restKm = legKm(start, c.length - 1);
  const minPerKm = whole.distanceKm > 0 ? whole.durationMin / whole.distanceKm : 2;

  let steps = whole.steps.filter(st => st.idx > start).map(({ idx, ...st }) => st);
  const next = whole.steps.find(st => st.idx > start);
  if (next && steps.length) steps[0] = { ...steps[0], distanceM: Math.round(legKm(start, next.idx) * 1000) };   // distance to the next turn
  if (!steps.length) steps = [{ instruction: "You have arrived", distanceM: 0, durationMin: 0, at: rest[rest.length - 1] }];

  let lead = null;
  if (offRoute) {
    const j = rest[0];
    lead = await exports.navigate(from, { lat: j[0], lng: j[1] });
    const ls = lead.steps.filter(st => st.instruction !== "You have arrived");
    if (ls.length) ls[ls.length - 1] = { ...ls[ls.length - 1], instruction: `${ls[ls.length - 1].instruction} — back onto the passenger's route` };
    lead = { ...lead, steps: ls };
  }
  const km = (lead?.distanceKm || 0) + restKm;
  const min = (lead?.durationMin || 0) + restKm * minPerKm;
  return {
    distanceKm:  Math.round(km * 10) / 10,
    durationMin: Math.max(1, Math.round(min)),
    coordinates: [...(lead?.coordinates || []), ...rest],
    steps:       [...(lead?.steps || []), ...steps],
    rejoining:   !!lead,
  };
};

// ── Nearby safe places from OpenStreetMap (Overpass API) ───────────────────
// police: police stations · hospital: hospitals/clinics · public: staffed,
// busy public places (malls, markets, fuel stations, pharmacies)
const SAFE_TAGS = {
  police:   ['["amenity"="police"]'],
  hospital: ['["amenity"="hospital"]', '["amenity"="clinic"]'],
  public:   ['["shop"="mall"]', '["amenity"="marketplace"]', '["amenity"="fuel"]', '["amenity"="pharmacy"]'],
};
const typeOf = (t = {}) =>
  t.amenity === "police" ? "police"
  : (t.amenity === "hospital" || t.amenity === "clinic") ? "hospital"
  : "public";

// Fallback for safePlaces: Nominatim keyword search inside a box around `near`
const NOMINATIM_TERMS = { police: ["police"], hospital: ["hospital"], public: ["mall", "pharmacy"] };
const safePlacesViaNominatim = async (near, types, radiusM) => {
  const dLat = radiusM / 111320, dLng = radiusM / (111320 * Math.cos(near.lat * Math.PI / 180));
  const viewbox = [near.lng - dLng, near.lat + dLat, near.lng + dLng, near.lat - dLat].join(",");
  const out = [];
  for (const type of types) {
    for (const term of NOMINATIM_TERMS[type]) {
      const params = new URLSearchParams({ q: term, format: "jsonv2", addressdetails: "1", limit: "10", bounded: "1", viewbox, countrycodes: geo.countryCodes });
      const results = await throttled(() => getJson(`${geo.geocoderUrl}/search?${params}`));
      for (const r of results) {
        const lat = Number(r.lat), lng = Number(r.lon);
        out.push({
          id: `osm:${r.osm_type}/${r.osm_id}`, name: shortName(r) || r.display_name, type,
          kind: r.type, address: r.display_name, lat: round(lat), lng: round(lng),
          openingHours: null, phone: null,
          distanceKm: Math.round(haversine(near.lat, near.lng, lat, lng) * 10) / 10,
        });
      }
    }
  }
  const seen = new Set();
  return out.filter(p => !seen.has(p.id) && seen.add(p.id))
    .sort((a, b) => a.distanceKm - b.distanceKm).slice(0, config.safePlaces.maxResults);
};

exports.safePlaces = async (near, type) => {  const sp = config.safePlaces;
  const types = type && SAFE_TAGS[type] ? [type] : Object.keys(SAFE_TAGS);
  const r = sp.radiusMeters;
  const parts = types.flatMap(t => SAFE_TAGS[t]).map(tag => `nwr${tag}(around:${r},${near.lat},${near.lng});`).join("");
  const query = `[out:json][timeout:15];(${parts});out center 120;`;
  const key = `sp:${types.join(",")}:${round(near.lat, 3)}:${round(near.lng, 3)}`;
  return cached(key, async () => {
    let data = null, lastError = "could not be reached";
    for (const url of sp.overpassUrls) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "User-Agent": geo.userAgent, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ data: query }),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) { lastError = `returned an error (${res.status})`; continue; }
        data = await res.json();
        break;
      } catch (e) {
        lastError = "could not be reached";
      }
    }
    if (!data) {
      // Overpass busy → same OpenStreetMap data through Nominatim, bounded to the area
      const fallback = await safePlacesViaNominatim(near, types, r).catch(() => null);
      if (fallback) return fallback;
      throw new GeoError(`The safe-places service ${lastError}. Try again, or search for a place by name.`, 503);
    }
    const seen = new Set();
    return (data.elements || [])
      .map(e => {
        const lat = e.lat ?? e.center?.lat, lng = e.lon ?? e.center?.lon;
        const t = e.tags || {};
        if (lat == null || !t.name) return null;      // unnamed places are hard to find in a hurry
        const a = [t["addr:housenumber"], t["addr:street"], t["addr:suburb"] || t["addr:city"]].filter(Boolean).join(", ");
        return {
          id: `osm:${e.type}/${e.id}`, name: t["name:en"] || t.name, type: typeOf(t),
          kind: t.amenity || t.shop, address: a, lat: round(lat), lng: round(lng),
          openingHours: t.opening_hours || null, phone: t.phone || t["contact:phone"] || null,
          distanceKm: Math.round(haversine(near.lat, near.lng, lat, lng) * 10) / 10,
        };
      })
      .filter(p => p && !seen.has(p.name + p.type) && seen.add(p.name + p.type))
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, sp.maxResults);
  });
};

exports.GeoError = GeoError;
