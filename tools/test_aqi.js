// Checks src/pkjs/aqi.js. Run: node tools/test_aqi.js
var assert = require('assert');
var aqi = require('../src/pkjs/aqi');

// Worked example from the AirNow forum's NowCast page: 28.4 ug/m3, AQI 87.
var sample = [21, null, 35, 49.2, 48.6, 53.7, 66.2, 69.2, 64.9, 50, 43, 34.9];
assert.strictEqual(Math.floor(aqi.nowcast(sample) * 10) / 10, 28.4);
assert.strictEqual(aqi.toAqi(aqi.nowcast(sample), aqi.PM25_BANDS, 10), 87);

// Every band edge lands exactly on its AQI, and 500 is not a ceiling.
[[aqi.PM25_BANDS, 10], [aqi.PM10_BANDS, 1]].forEach(function(t) {
  t[0].forEach(function(b) {
    assert.strictEqual(aqi.toAqi(b[0], t[0], t[1]), b[2]);
    assert.strictEqual(aqi.toAqi(b[1], t[0], t[1]), b[3]);
  });
});
assert(aqi.toAqi(400, aqi.PM25_BANDS, 10) > 500);

// Completeness: two of the newest three hours.
assert.strictEqual(aqi.nowcast([null, null, 10, 10, 10]), null);
assert.strictEqual(aqi.nowcast([null, 10, 10]), 10);
assert.strictEqual(aqi.nowcast([0, 0, 0]), 0);
assert.strictEqual(aqi.nowcast([]), null);

function response(pm25, extra) {   // pm25 oldest first, ending at 14:00
  var cur = { time: '2026-07-16T14:45', us_aqi: 90 };
  Object.keys(extra || {}).forEach(function(k) { cur[k] = extra[k]; });
  var time = pm25.map(function(_, i) {
    var h = 14 - (pm25.length - 1 - i);
    return '2026-07-16T' + (h < 10 ? '0' : '') + h + ':00';
  });
  return { current: cur, hourly: { time: time, pm2_5: pm25,
           pm10: pm25.map(function() { return 20; }) } };
}

// Smoke that arrived three hours ago: hazardous now, though the plain average
// of the same hours is not.
var smoke = [10, 10, 10, 10, 10, 10, 10, 10, 10, 300, 350, 400];
assert(aqi.currentAqi(response(smoke)) > 300);
assert(aqi.toAqi(smoke.reduce(function(a, b) { return a + b; }) / 12,
                 aqi.PM25_BANDS, 10) < 200);

// Forecast hours after the current one are ignored.
var ahead = response([5, 5, 5, 5]);
ahead.hourly.time.push('2026-07-16T15:00');
ahead.hourly.pm2_5.push(400);
assert.strictEqual(aqi.currentAqi(ahead), 28);

// The worst pollutant wins; missing hourly data falls back; no data is null.
assert.strictEqual(aqi.currentAqi(response([5, 5, 5], { us_aqi_ozone: 133.4 })), 133);
assert.strictEqual(aqi.currentAqi({ current: { time: '2026-07-16T14:45', us_aqi: 90 } }), 90);
assert.strictEqual(aqi.currentAqi({ current: { us_aqi: null } }), null);
assert.strictEqual(aqi.currentAqi(null), null);
console.log('aqi: all checks passed');
