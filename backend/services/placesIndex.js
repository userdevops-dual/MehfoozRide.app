// services/placesIndex.js — spelling-tolerant search over data/lahore-places.json
// (≈5,600 named places in Lahore from OpenStreetMap; rebuild with
// scripts/build-lahore-places.js).
//
// Used by services/geo.js next to Nominatim: Nominatim needs the exact spelling,
// this index also finds "jhoar town" → Johar Town, "gardan town" → Garden Town,
// "liberty markeet" → Liberty Market, "gulberg iii" → Gulberg III.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'lahore-places.json');

const ROMAN = { i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9', x: '10', xi: '11', xii: '12' };
const STOP = new Set(['the', 'of', 'and', 'e', 'lahore', 'pakistan', 'road', 'rd']);
// Common Urdu/English and short forms people type → the word OSM uses
const SYNONYM = {
  masjid: 'mosque', masjed: 'mosque', bazaar: 'bazar', mkt: 'market', ph: 'phase', phs: 'phase',
  blk: 'block', sec: 'sector', hosp: 'hospital', hospitel: 'hospital', uni: 'university', univ: 'university',
  stn: 'station', chok: 'chowk', chouk: 'chowk', bagh: 'garden', gardens: 'garden', colony: 'colony',
  mall: 'mall', plaza: 'plaza', twn: 'town', tn: 'town', st: 'street', clg: 'college', collage: 'college',
};

// "Gulshan-e-Ravi" → "gulshan e ravi", "Phase V" → "phase 5", "NCBA&E" → "ncba and e"
const normalize = (s) => String(s || '')
  .toLowerCase()
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ')
  .split(' ').filter(Boolean)
  .map(w => ROMAN[w] || SYNONYM[w] || w)
  .join(' ');

// "NCBA&E" is also typed as "ncbae": a second spelling with '&' simply removed
const variants = (s) => {
  const out = [normalize(s)];
  if (/&/.test(s)) out.push(normalize(String(s).replace(/s*&s*/g, '')));
  return out;
};

const tokensOf = (norm) => norm.split(' ').filter(w => w && !STOP.has(w));

// Edit distance with an early exit once it exceeds `max`
const lev = (a, b, max = 99) => {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j), prev2 = prev;
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev2 = prev; prev = cur;
  }
  return prev[b.length];
};

const sim = (a, b) => {
  const m = Math.max(a.length, b.length);
  if (!m) return 0;
  const d = lev(a, b, Math.ceil(m * 0.4));
  return 1 - d / m;
};

// How well a query token matches a name token: typos and prefixes ("markt" → market)
const tokenSim = (q, n) => {
  if (q === n) return 1;
  if (q.length >= 3 && n.startsWith(q)) return 0.93;
  if (/^\d+$/.test(q) || /^\d+$/.test(n)) return 0; // numbers must match exactly
  return sim(q, n);
};

let index = null;
const load = () => {
  if (index) return index;
  let places = [];
  try { places = JSON.parse(fs.readFileSync(FILE, 'utf8')).places || []; }
  catch { console.warn('⚠️  data/lahore-places.json missing — run: node scripts/build-lahore-places.js'); }
  const areas = places.filter(p => p.kind === 'area');
  index = places.map((p) => {
    const names = [...new Set([p.name, ...(p.alt || [])].flatMap(variants).filter(Boolean))];
    // Nearest named area (within ~2 km) to show with the place: "Jinnah Hospital, Johar Town"
    let area = null, best = 0.0004;
    if (p.kind !== 'area') {
      for (const a of areas) {
        const d = (a.lat - p.lat) ** 2 + (a.lng - p.lng) ** 2;
        if (d < best && a.name !== p.name) { best = d; area = a.name; }
      }
    }
    return { ...p, area, names: names.map(n => ({ full: n, compact: n.replace(/ /g, ''), tokens: tokensOf(n) })) };
  });
  return index;
};

const KIND_WEIGHT = { area: 1, shopping: 1, education: 1, hospital: 1, transport: 1, landmark: 0.99, park: 0.98, police: 0.98, road: 0.97, worship: 0.95 };

const scoreName = (qNorm, qCompact, qTokens, n) => {
  if (n.full === qNorm || n.compact === qCompact) return 1;
  let score = sim(qCompact, n.compact);                               // whole string, spaces ignored
  if (n.full.startsWith(qNorm) && qNorm.length >= 4) score = Math.max(score, 0.95);
  if (qTokens.length && n.tokens.length) {
    // every query word must match some word of the name
    let total = 0, weight = 0, worst = 1;
    for (const qt of qTokens) {
      let bestT = 0;
      for (const nt of n.tokens) { const s = tokenSim(qt, nt); if (s > bestT) bestT = s; }
      total += bestT * qt.length; weight += qt.length; worst = Math.min(worst, bestT);
    }
    if (worst >= 0.7) {
      const coverage = Math.min(1, qTokens.length / n.tokens.length);  // "gulberg" vs "gulberg 3 main market"
      score = Math.max(score, (total / weight) * (0.9 + 0.1 * coverage));
    }
  }
  return score;
};

const km = (a, b) => {
  const R = 6371, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// → [{ id, name, address, lat, lng, distanceKm, score }] best first
exports.search = (query, near, { limit = 8, minScore = 0.8 } = {}) => {
  const qNorm = normalize(query);
  const qCompact = qNorm.replace(/ /g, '');
  const qTokens = tokensOf(qNorm);
  if (qCompact.length < 3) return [];
  const hits = [];
  for (const p of load()) {
    let s = 0;
    for (const n of p.names) { const v = scoreName(qNorm, qCompact, qTokens, n); if (v > s) s = v; }
    if (s >= minScore) hits.push({ p, score: s * (KIND_WEIGHT[p.kind] || 0.97) });
  }
  hits.sort((a, b) => b.score - a.score || (near ? km(near, a.p) - km(near, b.p) : 0));
  const out = [];
  for (const { p, score } of hits) {
    // same name within 1 km already listed → skip
    if (out.some(o => o.rawName === p.name && km(o, p) < 1)) continue;
    const name = p.area && p.kind !== 'area' ? `${p.name}, ${p.area}` : p.name;
    out.push({
      id: `lhr-${p.lat},${p.lng}`, rawName: p.name, name,
      address: [p.name, p.area, 'Lahore'].filter(Boolean).join(', '),
      lat: p.lat, lng: p.lng,
      distanceKm: near ? Math.round(km(near, p) * 10) / 10 : null,
      score: Math.round(score * 100) / 100,
    });
    if (out.length >= limit) break;
  }
  return out.map(({ rawName, ...o }) => o);
};

// 0–1: how well a place name matches what was typed
exports.relevance = (query, name) => {
  const qNorm = normalize(query), qCompact = qNorm.replace(/ /g, ''), qTokens = tokensOf(qNorm);
  return Math.max(0, ...variants(name).map(full => scoreName(qNorm, qCompact, qTokens, { full, compact: full.replace(/ /g, ''), tokens: tokensOf(full) })));
};

exports.size = () => load().length;
exports.normalize = normalize;
