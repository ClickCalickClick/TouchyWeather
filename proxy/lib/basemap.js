// Background map for the radar image, drawn from OpenFreeMap vector tiles
// (OpenStreetMap data, OpenMapTiles schema: https://openmaptiles.org/schema/).
//
// Drawing the map here, rather than recolouring somebody's raster tiles, lets
// every feature use an exact Pebble colour. Pebble has four levels per channel,
// so land and water that look different on a phone can round to the same grey.
//
// Two layers are returned because the radar goes between them: the geometry
// (land, water, roads) below, the place names and map credit above.

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const Protobuf = require('pbf');
const { VectorTile } = require('@mapbox/vector-tile');
const opentype = require('opentype.js');

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const TILEJSON_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;
const USER_AGENT = 'TouchyWeather/1.0 (+https://github.com/ClickCalickClick/TouchyWeather)';

const TILE_SIZE = 256;

// Neutral greys for land and water, so neither can be mistaken for rain.
const LAND = '#AAAAAA';
const WATER = '#555555';
const ROAD = '#AAAA55';
const LABEL = '#000055';
const HALO = '#FFFFFF';

const ROAD_WIDTHS = { motorway: 1.6, trunk: 1.2, primary: 1 };

const PLACE_SIZES = { city: 13, town: 11, village: 10 };
const PLACE_ORDER = ['city', 'town', 'village'];
const MAX_LABELS = 6;
const LABEL_GAP = 4;
const CROSSHAIR_CLEARANCE = 9; // the watch draws a + on the centre pixel

const CREDIT = '© OpenMapTiles © OpenStreetMap';
const CREDIT_SIZE = 8.5;
const CREDIT_H = 11;

// Text is drawn as outlines because the serverless runtime has no fonts.
const font = opentype.parse(toArrayBuffer(
  fs.readFileSync(path.join(__dirname, '..', 'fonts', 'Inter-SemiBold.ttf'))));

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function get(url) {
  return fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

// The tile address contains the date of the weekly data build, so it has to be
// looked up rather than hard-coded.
let template = null;
let templateAt = 0;
async function tileTemplate() {
  if (template && Date.now() - templateAt < TILEJSON_TTL_MS) return template;
  const res = await get(TILEJSON_URL);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${TILEJSON_URL}`);
  template = (await res.json()).tiles[0];
  templateAt = Date.now();
  return template;
}

async function fetchTile(z, x, y) {
  const url = (await tileTemplate())
    .replace('{z}', z).replace('{x}', x).replace('{y}', y);
  const res = await get(url);
  if (res.status === 204 || res.status === 404) return null; // nothing mapped here
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length ? new VectorTile(new Protobuf(buf)) : null;
}

function eachFeature(tile, layerName, fn) {
  const layer = tile.layers[layerName];
  if (!layer) return;
  for (let i = 0; i < layer.length; i++) fn(layer.feature(i), TILE_SIZE / layer.extent);
}

function pathData(feature, scale, left, top) {
  let d = '';
  for (const line of feature.loadGeometry()) {
    line.forEach((p, i) => {
      const x = (left + p.x * scale).toFixed(1);
      const y = (top + p.y * scale).toFixed(1);
      d += `${i ? 'L' : 'M'}${x} ${y}`;
    });
    if (feature.type === 3) d += 'Z';
  }
  return d;
}

function hasGlyphs(text) {
  return [...text].every((ch) => font.charToGlyphIndex(ch) > 0);
}

// The local name when the font can draw it, otherwise a Latin-script one.
function placeName(props) {
  return [props['name:latin'], props.name_en, props.name_int, props.name]
    .find((n) => n && hasGlyphs(n));
}

function textPath(text, x, baseline, size) {
  return font.getPath(text, x, baseline, size).toPathData(1);
}

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function placeLabels(places, w, h) {
  const taken = [
    { x: w / 2 - CROSSHAIR_CLEARANCE, y: h / 2 - CROSSHAIR_CLEARANCE,
      w: 2 * CROSSHAIR_CLEARANCE, h: 2 * CROSSHAIR_CLEARANCE },
    { x: 0, y: h - CREDIT_H, w, h: CREDIT_H },
  ];
  places.sort((a, b) =>
    PLACE_ORDER.indexOf(a.cls) - PLACE_ORDER.indexOf(b.cls) || a.rank - b.rank);

  const labels = [];
  const used = new Set();
  for (const p of places) {
    if (labels.length >= MAX_LABELS) break;
    if (used.has(p.name)) continue;
    const size = PLACE_SIZES[p.cls];
    const tw = font.getAdvanceWidth(p.name, size);
    if (tw > w - 4) continue;
    const x = Math.max(2, Math.min(w - 2 - tw, p.x - tw / 2));
    // Centred on the place, or else just above or below it, which is what
    // keeps the name of the town the user is standing in off the crosshair.
    const shift = CROSSHAIR_CLEARANCE + size / 2 + 2; // clears it from dead centre
    for (const cy of [p.y, p.y - shift, p.y + shift]) {
      const top = Math.max(1, cy - size / 2);
      const box = { x: x - LABEL_GAP, y: top - 1, w: tw + 2 * LABEL_GAP, h: size + 2 };
      if (taken.some((t) => overlaps(box, t))) continue;
      taken.push(box);
      used.add(p.name);
      labels.push(textPath(p.name, x, top + size * 0.86, size));
      break;
    }
  }
  return labels;
}

function svg(w, h, body) {
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${body}</svg>`))
    .png()
    .toBuffer();
}

// Draw the w × h window whose top-left corner is world pixel (originX, originY)
// at zoom z. Resolves to { base, labels, complete }; `complete` is false when a
// map tile could not be loaded and its area was left as plain land.
async function drawBasemap({ z, originX, originY, w, h, log }) {
  const world = 1 << z;
  const jobs = [];
  for (let ty = Math.floor(originY / TILE_SIZE); ty * TILE_SIZE < originY + h; ty++) {
    if (ty < 0 || ty >= world) continue;
    for (let tx = Math.floor(originX / TILE_SIZE); tx * TILE_SIZE < originX + w; tx++) {
      const x = ((tx % world) + world) % world;
      jobs.push(fetchTile(z, x, ty).then(
        (tile) => {
          if (log) log(tile ? 'map ok' : 'map empty', { x, y: ty });
          return { tile, left: tx * TILE_SIZE - originX, top: ty * TILE_SIZE - originY };
        },
        (e) => {
          if (log) log('map FAIL', { x, y: ty, err: String(e && e.message || e) });
          return { failed: true };
        }));
    }
  }
  const tiles = await Promise.all(jobs);

  let water = '';
  let rivers = '';
  const roads = { motorway: '', trunk: '', primary: '' };
  const places = [];
  for (const { tile, left, top } of tiles) {
    if (!tile) continue;
    eachFeature(tile, 'water', (f, s) => { water += pathData(f, s, left, top); });
    eachFeature(tile, 'waterway', (f, s) => {
      if (f.properties.class === 'river') rivers += pathData(f, s, left, top);
    });
    eachFeature(tile, 'transportation', (f, s) => {
      const cls = f.properties.class;
      if (cls in roads && f.type === 2) roads[cls] += pathData(f, s, left, top);
    });
    eachFeature(tile, 'place', (f, s) => {
      const cls = f.properties.class;
      const name = placeName(f.properties);
      if (!(cls in PLACE_SIZES) || !name) return;
      const p = f.loadGeometry()[0][0];
      const x = left + p.x * s;
      const y = top + p.y * s;
      if (x < 0 || x >= w || y < 0 || y >= h) return;
      places.push({ cls, name, x, y, rank: f.properties.rank || 99 });
    });
  }

  const line = (d, colour, width) => d &&
    `<path d="${d}" fill="none" stroke="${colour}" stroke-width="${width}" stroke-linejoin="round"/>`;
  const base = svg(w, h,
    `<g shape-rendering="crispEdges"><rect width="${w}" height="${h}" fill="${LAND}"/>` +
    (water && `<path d="${water}" fill="${WATER}"/>`) +
    line(rivers, WATER, 1) +
    line(roads.primary, ROAD, ROAD_WIDTHS.primary) +
    line(roads.trunk, ROAD, ROAD_WIDTHS.trunk) +
    line(roads.motorway, ROAD, ROAD_WIDTHS.motorway) + '</g>');

  const names = placeLabels(places, w, h).join('');
  const creditW = font.getAdvanceWidth(CREDIT, CREDIT_SIZE);
  const credit = textPath(CREDIT, (w - creditW) / 2, h - 2.5, CREDIT_SIZE);
  const labels = svg(w, h,
    (names && `<path d="${names}" fill="${LABEL}" stroke="${HALO}" stroke-width="3" ` +
      `stroke-linejoin="round"/><path d="${names}" fill="${LABEL}"/>`) +
    `<rect y="${h - CREDIT_H}" width="${w}" height="${CREDIT_H}" fill="${HALO}"/>` +
    `<path d="${credit}" fill="#000000"/>`);

  return {
    base: await base,
    labels: await labels,
    complete: tiles.every((t) => !t.failed),
  };
}

module.exports = { drawBasemap };
