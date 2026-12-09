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
exports.routes = async (from, to) => {
  const coords = `${from.lng},${from.lat};${to.lng},${to.lat}`;
  const params = new URLSearchParams({
    alternatives: String(geo.maxAlternatives), overview: "full", geometries: "geojson", steps: "false",
  });
  const key = `rt:${round(from.lat, 4)},${round(from.lng, 4)}>${round(to.lat, 4)},${round(to.lng, 4)}`;
  return cached(key, async () => {
    const data = await getJson(`${geo.routingUrl}/route/v1/driving/${coords}?${params}`);
    if (data.code !== "Ok" || !data.routes?.length) {
      throw new GeoError(data.code === "NoRoute" ? "No road route was found between these places." : "Route could not be calculated.", 422);
    }
    return data.routes.slice(0, geo.maxAlternatives).map((r, index) => ({
      index,
      distanceKm:  Math.round(r.distance / 100) / 10,
      durationMin: Math.max(1, Math.round(r.duration / 60)),
      summary:     r.legs?.[0]?.summary || "",
      // GeoJSON is [lng, lat] — return [lat, lng] for the app
      coordinates: r.geometry.coordinates.map(([lng, lat]) => [round(lat), round(lng)]),
    }));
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

exports.navigate = async (from, to) => {
  const coords = `${from.lng},${from.lat};${to.lng},${to.lat}`;
  const params = new URLSearchParams({ alternatives: "false", overview: "full", geometries: "geojson", steps: "true" });
  const key = `nav:${round(from.lat, 4)},${round(from.lng, 4)}>${round(to.lat, 4)},${round(to.lng, 4)}`;
  return cached(key, async () => {
    const data = await getJson(`${geo.routingUrl}/route/v1/driving/${coords}?${params}`);
    const r = data.routes?.[0];
    if (data.code !== "Ok" || !r) throw new GeoError("Route could not be calculated.", 422);
    const steps = (r.legs?.[0]?.steps || [])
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
