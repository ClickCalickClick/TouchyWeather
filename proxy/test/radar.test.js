// Runs the radar endpoint against synthetic tiles (no network).
//   cd proxy && npm ci && npm test
const test = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const Protobuf = require('pbf');
const radar = require('../api/radar.js');

const CLEAR = [0, 0, 0, 0];
const RAIN = [0, 163, 224, 255]; // Universal Blue, 20 dBZ

function tile(pixel) {
  const buf = Buffer.alloc(256 * 256 * 4);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) buf.set(pixel(x, y), (y * 256 + x) * 4);
  }
  return sharp(buf, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
}

// Fractional position 0.5/0.5 inside radar tile 40/45 and its base tile, so the
// 40x40 radar crop is centred on tile pixel (128, 128).
const N = 128;
const LON = (40.5 / N) * 360 - 180;
const LAT = (Math.atan(Math.sinh(Math.PI * (1 - (2 * 45.5) / N))) * 180) / Math.PI;

// Minimal vector tile encoder. Coordinates are 0..4096 across the tile.
const zigzag = (n) => (n << 1) ^ (n >> 31);
function vectorTile(layers) {
  const pbf = new Protobuf();
  for (const [name, features] of Object.entries(layers)) {
    pbf.writeMessage(3, () => {
      const keys = [];
      const values = [];
      pbf.writeVarintField(15, 2);
      pbf.writeStringField(1, name);
      for (const { type, points, props } of features) {
        const tags = [];
        for (const [k, v] of Object.entries(props)) {
          tags.push(keys.push(k) - 1, values.push(v) - 1);
        }
        const geometry = [];
        let [cx, cy] = [0, 0];
        points.forEach(([x, y], n) => {
          if (n === 0) geometry.push(9);
          if (n === 1) geometry.push(((points.length - 1) << 3) | 2);
          geometry.push(zigzag(x - cx), zigzag(y - cy));
          [cx, cy] = [x, y];
        });
        if (type === 3) geometry.push(15);
        pbf.writeMessage(2, () => {
          pbf.writePackedVarint(2, tags);
          pbf.writeVarintField(3, type);
          pbf.writePackedVarint(4, geometry);
        });
      }
      keys.forEach((k) => pbf.writeStringField(3, k));
      values.forEach((v) => pbf.writeMessage(4, () => {
        if (typeof v === 'string') pbf.writeStringField(1, v);
        else pbf.writeVarintField(4, v);
      }));
    });
  }
  return Buffer.from(pbf.finish());
}

// Every map tile is the same: water on its right half, a motorway across it and
// a city with the given name. The rendered window is centred on a tile corner,
// so it shows the outer 80 px of four of them.
function mapTile(name = 'Springfield', cls = 'city', point = [640, 400]) {
  return vectorTile({
    water: [{ type: 3, props: { class: 'lake' },
      points: [[2048, 0], [4096, 0], [4096, 4096], [2048, 4096]] }],
    transportation: [{ type: 2, props: { class: 'motorway' },
      points: [[0, 1000], [4096, 1000]] }],
    place: [{ type: 1, props: { class: cls, rank: 1, name }, points: [point] }],
  });
}
const EMPTY_MAP = vectorTile({});

async function render({ map = EMPTY_MAP, mapStatus = 200, rad, radStatus = 200, lon = LON }) {
  const urls = [];
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    urls.push(url);
    if (url.endsWith('weather-maps.json')) {
      return new Response(JSON.stringify({
        host: 'https://rad.test', radar: { past: [{ time: 1, path: '/v2/radar/1' }] },
      }));
    }
    if (url === 'https://tiles.openfreemap.org/planet') {
      return new Response(JSON.stringify({ tiles: ['https://map.test/{z}/{x}/{y}.pbf'] }));
    }
    if (url.startsWith('https://map.test')) {
      return new Response(mapStatus === 200 ? map : 'no', { status: mapStatus });
    }
    if (url.startsWith('https://rad.test')) {
      return new Response(radStatus === 200 ? rad : 'no', { status: radStatus });
    }
    throw new Error(`unexpected request: ${url}`);
  };
  const out = { status: 0, body: null, headers: {}, urls };
  const res = {
    setHeader(name, value) { out.headers[name] = value; },
    status(code) { out.status = code; return this; },
    send(body) { out.body = body; },
  };
  try {
    await radar({ query: { lat: String(LAT), lon: String(lon) } }, res);
  } finally {
    global.fetch = realFetch;
  }
  return out;
}

const count = (buf, value) => buf.filter((v) => v === value).length;
const at = (buf, x, y) => buf[y * 160 + x];
const LAND = 0b11101010;
const WATER = 0b11010101;
const ROAD = 0b11101001;
const LABEL = 0b11000001;

let CLEAR_RADAR;
test.before(async () => { CLEAR_RADAR = await tile(() => CLEAR); });

test('land, water, roads and names are drawn in their own Pebble colours', async () => {
  const { status, body, headers } = await render({ map: mapTile(), rad: CLEAR_RADAR });
  assert.strictEqual(status, 200);
  assert.strictEqual(body.length, 160 * 160);
  assert.ok(count(body, LAND) > 5000);
  assert.ok(count(body, WATER) > 5000);
  assert.ok(count(body, ROAD) > 100);
  assert.ok(count(body, LABEL) > 50);
  assert.strictEqual(headers['Cache-Control'], 'public, max-age=300');
});

test('a name the font cannot draw is left out', async () => {
  const { status, body } = await render({ map: mapTile('東京'), rad: CLEAR_RADAR });
  assert.strictEqual(status, 200);
  assert.strictEqual(count(body, LABEL), 0);
});

test('the place at the very centre keeps its name, clear of the crosshair', async () => {
  for (const cls of ['city', 'town', 'village']) {
    const { body } = await render({ map: mapTile('Springfield', cls, [0, 0]), rad: CLEAR_RADAR });
    assert.ok(count(body, LABEL) > 50, `${cls} name is missing`);
    for (let y = 72; y < 88; y++) {
      for (let x = 72; x < 88; x++) assert.notStrictEqual(at(body, x, y), LABEL);
    }
  }
});

test('a missing map still shows the radar, but is not cached', async () => {
  const { status, body, headers } = await render({
    mapStatus: 503, rad: await tile(() => RAIN),
  });
  assert.strictEqual(status, 200);
  assert.notStrictEqual(at(body, 80, 80), LAND);
  assert.notStrictEqual(at(body, 20, 20), LAND);
  assert.strictEqual(headers['Cache-Control'], 'no-store');
});

test('a lone shower in a small tile is drawn', async () => {
  const rad = await tile((x, y) => (Math.hypot(x - 128, y - 128) < 6 ? RAIN : CLEAR));
  assert.ok(rad.length <= 1500, `tile is ${rad.length} bytes`);
  const { status, body } = await render({ rad });
  assert.strictEqual(status, 200);
  assert.notStrictEqual(at(body, 80, 80), LAND);
  assert.strictEqual(at(body, 10, 80), LAND);
});

test('a grey placeholder tile is not drawn', async () => {
  const rad = await tile((x, y) => (y > 120 && y < 136 && x % 8 < 4 ? [90, 90, 90, 255] : CLEAR));
  assert.ok(rad.length <= 1500, `tile is ${rad.length} bytes`);
  const { status, body } = await render({ rad });
  assert.strictEqual(status, 200);
  assert.strictEqual(at(body, 80, 80), LAND);
});

test('a failed radar tile is an error, not a dry map', async () => {
  const { status } = await render({ radStatus: 429 });
  assert.strictEqual(status, 502);
});

test('tiles wrap at the antimeridian', async () => {
  const { status, urls } = await render({
    map: mapTile(), rad: CLEAR_RADAR, lon: 179.99,
  });
  assert.strictEqual(status, 200);
  const xs = urls.filter((u) => u.startsWith('https://rad.test')).map((u) => u.split('/')[8]);
  assert.deepStrictEqual([...new Set(xs)].sort(), ['0', '127']);
  const mapXs = urls.filter((u) => u.startsWith('https://map.test')).map((u) => u.split('/')[4]);
  assert.deepStrictEqual([...new Set(mapXs)].sort(), ['0', '511']);
});
