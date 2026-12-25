// TouchyWeather Radar Proxy — Vercel serverless function.
//
// Returns a 160x160 raw Pebble 8-bit pixel buffer (25,600 bytes) for the
// requested lat/lon: a background map (lib/basemap.js) with the latest
// RainViewer radar frame drawn between its geometry and its place names.
//
// The map is drawn at BASE_ZOOM. The radar overlay (RainViewer caps at z=7
// for 256px tiles) is fetched at RADAR_ZOOM and upsampled RADAR_SCALE× with
// cubic resampling to align pixel-for-pixel.
//
// Pebble 8-bit format per pixel: 0b11RRGGBB (R/G/B each 2 bits).
//
// Endpoint:  GET /api/radar?lat=<f>&lon=<f>[&format=base64][&debug=...]
//
// Auth: if the RADAR_SECRET environment variable is set, all requests must
// include a matching ?key= query parameter or they receive HTTP 401.
// Set RADAR_SECRET in the Vercel project dashboard (not in source).
//
// Response headers:
//   X-Radar-Time: unix seconds of the radar frame used
//   Cache-Control: public, max-age=300 (no-store if part of the map is missing)

const sharp = require('sharp');
const { drawBasemap } = require('../lib/basemap.js');

const TILE_SIZE = 256;
const BASE_ZOOM = 9;     // ~30 mi / 50 km wide window
const RADAR_ZOOM = 7;    // RainViewer 256px max
const RADAR_SCALE = 1 << (BASE_ZOOM - RADAR_ZOOM); // 4

const OUT_W = 160;
const OUT_H = 160;

// Fully transparent, so areas without rain don't cover the map below.
const TRANSPARENT_BG = { r: 0, g: 0, b: 0, alpha: 0 };

// RainViewer radar tile. Color scheme 2 = Universal Blue, options 1_1 =
// smoothed + snow visible.
function radarTileUrl(host, path, z, x, y) {
  return `${host}${path}/256/${z}/${x}/${y}/2/1_1.png`;
}

// Web-Mercator lon/lat -> fractional tile XY at zoom z.
function lonLatToTileXY(lon, lat, z) {
  const n = Math.pow(2, z);
  const x = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const y =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) *
    n;
  return { x, y };
}

async function fetchPng(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'TouchyWeather/1.0 (+https://github.com)' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return buf;
}

// RainViewer returns a small (~1.3 KB) "Zoom Level Not Supported"
// placeholder PNG with HTTP 200 for unsupported zoom/area combos.
// Size alone cannot identify it: a real tile holding only a shower or two is
// just as small, and dropping those showed a dry map to people in the rain.
// The placeholder is grey text, while any shower contains rain or snow colours
// with a channel spread of 24 or more, so small tiles are judged by colour.
const RADAR_PLACEHOLDER_MAX_BYTES = 1500;
const RADAR_MIN_COLOR_SPREAD = 24;

async function isRadarPlaceholder(buf) {
  if (buf.length > RADAR_PLACEHOLDER_MAX_BYTES) return false;
  const px = await sharp(buf).ensureAlpha().raw().toBuffer();
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] === 0) continue;
    const spread = Math.max(px[i], px[i + 1], px[i + 2]) -
                   Math.min(px[i], px[i + 1], px[i + 2]);
    if (spread >= RADAR_MIN_COLOR_SPREAD) return false;
  }
  return true;
}

// A missing radar tile must not be drawn as "no rain", so retry once and then
// let the error fail the whole request (the watch shows RADAR UNAVAILABLE).
const RADAR_RETRY_MS = 300;
async function fetchRadarTile(url) {
  try {
    return await fetchPng(url);
  } catch (e) {
    await new Promise((resolve) => setTimeout(resolve, RADAR_RETRY_MS));
    return fetchPng(url);
  }
}

// Quantize an RGBA buffer (length = w*h*4) to Pebble 8-bit, returning a
// Buffer of length w*h. Each output byte = 0b11RRGGBB (R/G/B 2 bits each).
function quantizeToPebble8(rgba, w, h) {
  const out = Buffer.alloc(w * h);
  for (let i = 0, j = 0; j < out.length; i += 4, j++) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    out[j] = 0xc0 | ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6);
  }
  return out;
}

// Generic stitcher: lay out `placedTiles` (each {buf, left, top}) onto a
// (canvasW × canvasH) canvas with `bg` background, then extract a
// (cropW × cropH) window at integer (cropX, cropY).
async function stitchAndCrop(placedTiles, canvasW, canvasH, bg, cropX, cropY, cropW, cropH) {
  const composites = placedTiles
    .filter((t) => t.buf)
    .map((t) => ({ input: t.buf, left: t.left, top: t.top }));
  const canvas = await sharp({
    create: { width: canvasW, height: canvasH, channels: 4, background: bg },
  })
    .composite(composites)
    .png()
    .toBuffer();
  return await sharp(canvas)
    .extract({ left: cropX, top: cropY, width: cropW, height: cropH })
    .png()
    .toBuffer();
}

// Build the OUT_W × OUT_H radar overlay aligned to the same lat/lon
// window as the basemap. Radar is sourced at RADAR_ZOOM and upscaled
// RADAR_SCALE× with cubic resampling.
async function makeRadarLayer(idx, frame, lon, lat, log) {
  // User's pixel position at BASE_ZOOM, then projected to RADAR_ZOOM.
  const baseT = lonLatToTileXY(lon, lat, BASE_ZOOM);
  const userBaseX = baseT.x * TILE_SIZE;
  const userBaseY = baseT.y * TILE_SIZE;
  const baseCropX0 = userBaseX - OUT_W / 2;
  const baseCropY0 = userBaseY - OUT_H / 2;
  // Equivalent crop window in RADAR_ZOOM pixel space.
  const radCropX0 = baseCropX0 / RADAR_SCALE;
  const radCropY0 = baseCropY0 / RADAR_SCALE;
  const radCropW = OUT_W / RADAR_SCALE; // 40
  const radCropH = OUT_H / RADAR_SCALE; // 40

  const txTL = Math.floor(radCropX0 / TILE_SIZE);
  const tyTL = Math.floor(radCropY0 / TILE_SIZE);
  const txBR = Math.floor((radCropX0 + radCropW) / TILE_SIZE);
  const tyBR = Math.floor((radCropY0 + radCropH) / TILE_SIZE);
  const tilesW = txBR - txTL + 1;
  const tilesH = tyBR - tyTL + 1;
  const worldTiles = 1 << RADAR_ZOOM;

  const placed = [];
  await Promise.all((function () {
    const ps = [];
    for (let dy = 0; dy < tilesH; dy++) {
      for (let dx = 0; dx < tilesW; dx++) {
        const xi = (((txTL + dx) % worldTiles) + worldTiles) % worldTiles;
        const yi = tyTL + dy;
        if (yi < 0 || yi >= worldTiles) continue; // past the poles: no tile exists
        ps.push(
          fetchRadarTile(radarTileUrl(idx.host, frame.path, RADAR_ZOOM, xi, yi))
            .then(async (b) => {
              const empty = await isRadarPlaceholder(b);
              placed.push({ buf: empty ? null : b, left: dx * TILE_SIZE, top: dy * TILE_SIZE });
              if (log) log(empty ? 'rad empty' : 'rad ok', { xi, yi, len: b.length });
            })
            .catch((e) => {
              if (log) log('rad FAIL', { xi, yi, err: String(e && e.message || e) });
              throw e;
            }),
        );
      }
    }
    return ps;
  })());

  const stitchW = tilesW * TILE_SIZE;
  const stitchH = tilesH * TILE_SIZE;
  const localX = radCropX0 - txTL * TILE_SIZE;
  const localY = radCropY0 - tyTL * TILE_SIZE;
  // Integer-pixel box that covers the float window, with a 1px guard.
  const extL = Math.max(0, Math.floor(localX) - 1);
  const extT = Math.max(0, Math.floor(localY) - 1);
  let extW = Math.ceil(radCropW + (localX - extL)) + 1;
  let extH = Math.ceil(radCropH + (localY - extT)) + 1;
  if (extL + extW > stitchW) extW = stitchW - extL;
  if (extT + extH > stitchH) extH = stitchH - extT;

  const stitched = await stitchAndCrop(placed, stitchW, stitchH, TRANSPARENT_BG,
                                       extL, extT, extW, extH);
  // Upscale RADAR_SCALE× with cubic resampling.
  const upscaled = await sharp(stitched)
    .resize({ width: extW * RADAR_SCALE, height: extH * RADAR_SCALE, kernel: 'cubic' })
    .png()
    .toBuffer();

  // Final extract to OUT_W × OUT_H accounting for the sub-pixel guard.
  const subL = Math.max(0, Math.round((localX - extL) * RADAR_SCALE));
  const subT = Math.max(0, Math.round((localY - extT) * RADAR_SCALE));
  return await sharp(upscaled)
    .extract({ left: subL, top: subT, width: OUT_W, height: OUT_H })
    .png()
    .toBuffer();
}

module.exports = async (req, res) => {
  // Optional shared-secret auth. Set RADAR_SECRET (watch) and/or
  // RADAR_SECRET_MAC (Mac app, revocable independently — api-contract.md §5/§8)
  // in the Vercel dashboard; omit both to run without auth (local dev / forks).
  const allowedKeys = [process.env.RADAR_SECRET, process.env.RADAR_SECRET_MAC].filter(Boolean);
  if (allowedKeys.length && !allowedKeys.includes(req.query.key)) {
    res.status(401).send('unauthorized');
    return;
  }

  const debug = req.query.debug;
  const diag = { steps: [] };
  const log = (s, extra) => diag.steps.push(extra ? { s, ...extra } : { s });
  try {
    const lat = parseFloat(req.query.lat);
    const lon = parseFloat(req.query.lon);
    if (!isFinite(lat) || !isFinite(lon)) {
      res.status(400).send('lat/lon required');
      return;
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      res.status(400).send('lat/lon out of range');
      return;
    }
    log('parsed', { lat, lon });

    const idxRes = await fetch('https://api.rainviewer.com/public/weather-maps.json');
    if (!idxRes.ok) throw new Error(`rainviewer index ${idxRes.status}`);
    const idx = await idxRes.json();
    const past = (idx.radar && idx.radar.past) || [];
    if (!past.length) throw new Error('no radar frames');
    const frame = past[past.length - 1];
    log('rv frame', { time: frame.time });

    const center = lonLatToTileXY(lon, lat, BASE_ZOOM);
    const [map, radCropped] = await Promise.all([
      drawBasemap({
        z: BASE_ZOOM,
        originX: Math.round(center.x * TILE_SIZE - OUT_W / 2),
        originY: Math.round(center.y * TILE_SIZE - OUT_H / 2),
        w: OUT_W,
        h: OUT_H,
        log,
      }),
      makeRadarLayer(idx, frame, lon, lat, log),
    ]);
    const baseCropped = map.base;
    const labelsCropped = map.labels;
    // Don't let a CDN hold on to an image whose map is missing.
    const cacheControl = map.complete ? 'public, max-age=300' : 'no-store';

    if (debug === '1') {
      res.setHeader('Content-Type', 'application/json');
      res.status(200).send(JSON.stringify({ frame, idxHost: idx.host, BASE_ZOOM, RADAR_ZOOM, diag }, null, 2));
      return;
    }
    if (debug === 'base') {
      res.setHeader('Content-Type', 'image/png');
      res.status(200).send(baseCropped);
      return;
    }
    if (debug === 'rad') {
      res.setHeader('Content-Type', 'image/png');
      res.status(200).send(radCropped);
      return;
    }
    if (debug === 'labels') {
      res.setHeader('Content-Type', 'image/png');
      res.status(200).send(labelsCropped);
      return;
    }
    if (debug === 'composed') {
      const out = await sharp(baseCropped)
        .composite([
          { input: radCropped, blend: 'over' },
          { input: labelsCropped, blend: 'over' },
        ])
        .png()
        .toBuffer();
      res.setHeader('Content-Type', 'image/png');
      res.status(200).send(out);
      return;
    }

    const composedRgba = await sharp(baseCropped)
      .composite([
        { input: radCropped, blend: 'over' },
        { input: labelsCropped, blend: 'over' },
      ])
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const pebbleBytes = quantizeToPebble8(composedRgba.data, OUT_W, OUT_H);

    // PKJS XHR is unreliable for binary arraybuffer responses, so we
    // expose a base64 text mode for the watch path.
    if (req.query.format === 'base64') {
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('X-Radar-Time', String(frame.time));
      res.setHeader('Cache-Control', cacheControl);
      res.status(200).send(pebbleBytes.toString('base64'));
      return;
    }

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', pebbleBytes.length);
    res.setHeader('X-Radar-Time', String(frame.time));
    res.setHeader('Cache-Control', cacheControl);
    res.status(200).send(pebbleBytes);
  } catch (e) {
    console.error('radar error:', e);
    if (debug) {
      res.setHeader('Content-Type', 'application/json');
      res.status(502).send(JSON.stringify({ error: String(e && e.message), stack: String(e && e.stack), diag }, null, 2));
      return;
    }
    res.status(502).send('radar error: ' + (e && e.message));
  }
};
