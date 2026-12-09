// routes/mapRoutes.js — everything the in-app map (Leaflet in a WebView) needs,
// served by this server so the phone only has to reach the backend:
//   GET /map/leaflet/*            Leaflet library (from node_modules, no CDN)
//   GET /map/tiles/:z/:x/:y.png   OpenStreetMap tiles, fetched by the server and cached
//
// Why: some networks cannot reach unpkg.com / tile.openstreetmap.org from the phone
// (broken IPv6, blocked CDN), which left the map blank. The server fetches over IPv4,
// sends an identifying User-Agent as the OSM tile policy asks, and caches tiles so
// the same tile is not downloaded twice.
const express = require('express');
const path    = require('path');
const config  = require('../config/appConfig');
const { rateLimit } = require('../middleware/security');

const router = express.Router();

const TILE_URL   = (process.env.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png').trim();
const MAX_TILES  = 3000;                 // ≈ 60 MB at most in memory
const TILE_TTL   = 24 * 60 * 60 * 1000;  // keep a tile for a day
const tiles      = new Map();            // key → { buf, type, expires }
const inFlight   = new Map();            // key → Promise (same tile requested twice at once)

// Leaflet JS/CSS/images
router.use('/leaflet', express.static(path.join(path.dirname(require.resolve('leaflet/package.json')), 'dist'), {
  maxAge: '7d', immutable: true,
}));

// A map view loads 20–40 tiles, so this route has its own, higher limit
router.use('/tiles', rateLimit({ name: 'tiles', windowMs: 60 * 1000, max: 1500 }));

const fetchTile = async (z, x, y) => {
  const url = TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  const res = await fetch(url, {
    headers: { 'User-Agent': config.geo.userAgent, Referer: 'https://mehfoozride.app/' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) { const e = new Error(`tile server ${res.status}`); e.status = res.status; throw e; }
  return { buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || 'image/png' };
};

router.get('/tiles/:z/:x/:y.png', async (req, res) => {
  const z = Number(req.params.z), x = Number(req.params.x), y = Number(req.params.y);
  const max = 2 ** z;
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 19 || x < 0 || y < 0 || x >= max || y >= max) {
    return res.status(400).end();
  }
  const key = `${z}/${x}/${y}`;
  const hit = tiles.get(key);
  if (hit && hit.expires > Date.now()) {
    tiles.delete(key); tiles.set(key, hit);              // most recently used goes last
    res.set({ 'Content-Type': hit.type, 'Cache-Control': 'public, max-age=86400' });
    return res.send(hit.buf);
  }
  try {
    if (!inFlight.has(key)) inFlight.set(key, fetchTile(z, x, y).finally(() => inFlight.delete(key)));
    const tile = await inFlight.get(key);
    if (tiles.size >= MAX_TILES) tiles.delete(tiles.keys().next().value);
    tiles.set(key, { ...tile, expires: Date.now() + TILE_TTL });
    res.set({ 'Content-Type': tile.type, 'Cache-Control': 'public, max-age=86400' });
    res.send(tile.buf);
  } catch (e) {
    res.status(e.status === 404 ? 404 : 502).end();
  }
});

module.exports = router;
