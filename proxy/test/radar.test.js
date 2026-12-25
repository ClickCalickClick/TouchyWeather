// Runs the radar endpoint against synthetic tiles (no network).
//   cd proxy && npm ci && npm test
const test = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const radar = require('../api/radar.js');

const LAND = [251, 248, 243, 255];
const WATER = [213, 232, 235, 255];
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

async function render({ base, rad, radStatus = 200, lon = LON }) {
  const clear = await tile(() => CLEAR);
  const urls = [];
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    urls.push(url);
    if (url.endsWith('weather-maps.json')) {
      return new Response(JSON.stringify({
        host: 'https://rad.test', radar: { past: [{ time: 1, path: '/v2/radar/1' }] },
      }));
    }
    if (url.startsWith('https://rad.test')) {
      return new Response(radStatus === 200 ? rad : 'no', { status: radStatus });
    }
    return new Response(url.includes('only_labels') ? clear : base);
  };
  const out = { status: 0, body: null, urls };
  const res = {
    setHeader() {},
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
const GREY_LAND = 0b11101010;
const GREY_WATER = 0b11010101;

test('land and water stay distinguishable after Pebble quantization', async () => {
  const { status, body } = await render({
    base: await tile((x) => (x % 128 < 64 ? LAND : WATER)),
    rad: await tile(() => CLEAR),
  });
  assert.strictEqual(status, 200);
  assert.strictEqual(body.length, 160 * 160);
  assert.ok(count(body, GREY_LAND) > 8000);
  assert.ok(count(body, GREY_WATER) > 8000);
});

test('a lone shower in a small tile is drawn', async () => {
  const rad = await tile((x, y) => (Math.hypot(x - 128, y - 128) < 6 ? RAIN : CLEAR));
  assert.ok(rad.length <= 1500, `tile is ${rad.length} bytes`);
  const { status, body } = await render({ base: await tile(() => LAND), rad });
  assert.strictEqual(status, 200);
  assert.ok(body.length - count(body, GREY_LAND) > 1000);
});

test('a grey placeholder tile is not drawn', async () => {
  const rad = await tile((x, y) => (y > 120 && y < 136 && x % 8 < 4 ? [90, 90, 90, 255] : CLEAR));
  assert.ok(rad.length <= 1500, `tile is ${rad.length} bytes`);
  const { status, body } = await render({ base: await tile(() => LAND), rad });
  assert.strictEqual(status, 200);
  assert.strictEqual(count(body, GREY_LAND), body.length);
});

test('a failed radar tile is an error, not a dry map', async () => {
  const { status } = await render({ base: await tile(() => LAND), radStatus: 429 });
  assert.strictEqual(status, 502);
});

test('radar tiles wrap at the antimeridian', async () => {
  const { status, urls } = await render({
    base: await tile(() => LAND), rad: await tile(() => CLEAR), lon: 179.99,
  });
  assert.strictEqual(status, 200);
  const xs = urls.filter((u) => u.startsWith('https://rad.test')).map((u) => u.split('/')[8]);
  assert.deepStrictEqual([...new Set(xs)].sort(), ['0', '127']);
});
