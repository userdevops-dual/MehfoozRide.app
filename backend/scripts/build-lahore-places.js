// scripts/build-lahore-places.js — builds data/lahore-places.json, a local index of
// named places in Lahore taken from OpenStreetMap (via the Overpass API):
// areas, neighbourhoods, markets, malls, hospitals, universities, colleges,
// landmarks, stations, parks and main roads.
//
// The app searches places with Nominatim first; this index adds spelling-tolerant
// matching ("jhoar town" → Johar Town) and fills in places Nominatim misses.
// Run again whenever you want fresher data:   node scripts/build-lahore-places.js
require('dns').setDefaultResultOrder('ipv4first');
const fs = require('fs');
const path = require('path');

const BBOX = '31.30,74.10,31.75,74.60'; // south,west,north,east — Lahore and surroundings
const MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const QUERY = `[out:json][timeout:180];
(
  nwr["place"~"^(city|town|suburb|neighbourhood|quarter|village|hamlet|locality|borough)$"]["name"](${BBOX});
  nwr["amenity"~"^(university|college|hospital|clinic|marketplace|police|bus_station|townhall|courthouse|library|school)$"]["name"](${BBOX});
  nwr["shop"~"^(mall|department_store|supermarket)$"]["name"](${BBOX});
  nwr["leisure"~"^(park|stadium|sports_centre)$"]["name"](${BBOX});
  nwr["tourism"~"^(attraction|museum|hotel|zoo|theme_park)$"]["name"](${BBOX});
  nwr["historic"]["name"](${BBOX});
  nwr["railway"~"^(station|halt)$"]["name"](${BBOX});
  nwr["public_transport"="station"]["name"](${BBOX});
  nwr["aeroway"="aerodrome"]["name"](${BBOX});
  nwr["landuse"="residential"]["name"](${BBOX});
  nwr["building"]["name"]["building"~"^(university|college|hospital|commercial|retail|public|mosque)$"](${BBOX});
  nwr["amenity"="place_of_worship"]["name"]["religion"](${BBOX});
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary)$"]["name"](${BBOX});
);
out center tags;`;

const KIND = (t) =>
  t.place ? 'area' :
  t.highway ? 'road' :
  t.amenity === 'hospital' || t.amenity === 'clinic' || t.building === 'hospital' ? 'hospital' :
  ['university', 'college', 'school'].includes(t.amenity) || ['university', 'college'].includes(t.building) ? 'education' :
  t.shop || t.amenity === 'marketplace' ? 'shopping' :
  t.amenity === 'police' ? 'police' :
  t.railway || t.public_transport || t.amenity === 'bus_station' || t.aeroway ? 'transport' :
  t.amenity === 'place_of_worship' ? 'worship' :
  t.leisure ? 'park' :
  t.landuse === 'residential' ? 'area' :
  'landmark';

const englishName = (t) => t['name:en'] || (/[a-z]/i.test(t.name) ? t.name : null);

(async () => {
  let data = null;
  for (const url of MIRRORS) {
    try {
      console.log('Querying', url, '…');
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: QUERY }),
        headers: { 'User-Agent': 'MehfoozRide/1.0 (Final Year Project)' }, signal: AbortSignal.timeout(240000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
      break;
    } catch (e) { console.log('  failed:', e.message); }
  }
  if (!data) { console.error('All Overpass servers failed — try again later.'); process.exit(1); }

  const seen = new Map();   // name|kind → kept entry (roads: one entry per road name)
  const places = [];
  for (const el of data.elements) {
    const t = el.tags || {};
    const name = englishName(t);
    if (!name) continue;
    const lat = el.lat ?? el.center?.lat, lng = el.lon ?? el.center?.lon;
    if (lat == null || lng == null) continue;
    const kind = KIND(t);
    const alt = [t.alt_name, t.short_name, t.old_name, t.official_name, t['alt_name:en'], t['official_name:en']]
      .filter(Boolean).flatMap(s => s.split(';')).map(s => s.trim()).filter(s => /[a-z]/i.test(s) && s !== name);
    const key = `${name.toLowerCase()}|${kind}`;
    // Same name close by (a road split into many pieces, building + its area) → one entry
    const prev = seen.get(key);
    if (prev && Math.abs(prev.lat - lat) < 0.03 && Math.abs(prev.lng - lng) < 0.03) continue;
    const entry = { name, ...(alt.length ? { alt } : {}), kind, lat: Math.round(lat * 1e5) / 1e5, lng: Math.round(lng * 1e5) / 1e5 };
    seen.set(key, entry);
    places.push(entry);
  }

  const out = path.join(__dirname, '..', 'data', 'lahore-places.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({
    source: 'OpenStreetMap contributors (ODbL), via Overpass API',
    generatedAt: new Date().toISOString(), bbox: BBOX, count: places.length, places,
  }));
  const byKind = places.reduce((m, p) => ((m[p.kind] = (m[p.kind] || 0) + 1), m), {});
  console.log(`Saved ${places.length} places to ${out}`, byKind);
})();
