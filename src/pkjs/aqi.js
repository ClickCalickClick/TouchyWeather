// Current US AQI from an Open-Meteo air-quality response.
//
// Open-Meteo's `us_aqi` scores particulates on a plain 24-hour average, so when
// smoke arrives the card trails what AirNow and local sensors show by many
// hours. AirNow scores particulates with the EPA NowCast instead: a 12-hour
// weighted average that leans on the newest hours when the air is changing.
// This does the same with the hourly values. The gases keep Open-Meteo's own
// sub-indices, which already use short windows.
//
// This fixes the averaging only. The concentrations are still a regional model
// (about 45 km outside Europe), not a nearby monitor.

// [conc low, conc high, AQI low, AQI high] — 40 CFR 58 App. G, Table 2 (2024).
// The last row also extrapolates above AQI 500, as the rule specifies.
var PM25_BANDS = [
  [0, 9.0, 0, 50], [9.1, 35.4, 51, 100], [35.5, 55.4, 101, 150],
  [55.5, 125.4, 151, 200], [125.5, 225.4, 201, 300], [225.5, 325.4, 301, 500]
];
var PM10_BANDS = [
  [0, 54, 0, 50], [55, 154, 51, 100], [155, 254, 101, 150],
  [255, 354, 151, 200], [355, 424, 201, 300], [425, 604, 301, 500]
];
var GAS_INDICES = ['us_aqi_ozone', 'us_aqi_nitrogen_dioxide',
                   'us_aqi_carbon_monoxide', 'us_aqi_sulphur_dioxide'];

function isNum(v) { return typeof v === 'number' && isFinite(v); }

// `hours` is newest first, with null for a missing hour. Returns null unless
// two of the newest three hours are present (the EPA's completeness rule).
function nowcast(hours) {
  var recent = 0, min = Infinity, max = -Infinity, i;
  for (i = 0; i < hours.length && i < 12; i++) {
    if (!isNum(hours[i])) continue;
    if (i < 3) recent++;
    min = Math.min(min, hours[i]);
    max = Math.max(max, hours[i]);
  }
  if (recent < 2) return null;
  var weight = max > 0 ? Math.max(0.5, min / max) : 1;
  var sum = 0, total = 0;
  for (i = 0; i < hours.length && i < 12; i++) {
    if (!isNum(hours[i])) continue;
    var w = Math.pow(weight, i);
    sum += hours[i] * w;
    total += w;
  }
  return sum / total;
}

// `scale` is the truncation the rule asks for: 10 = one decimal, 1 = integer.
function toAqi(conc, bands, scale) {
  // The epsilon keeps 35.4 from truncating to 35.3 through float error.
  var c = Math.floor(Math.max(0, conc) * scale + 1e-6) / scale;
  var b = bands[bands.length - 1];
  for (var i = 0; i < bands.length; i++) {
    if (c <= bands[i][1]) { b = bands[i]; break; }
  }
  return Math.round((b[3] - b[2]) / (b[1] - b[0]) * (c - b[0]) + b[2]);
}

// The 12 hourly values ending at the current hour, newest first.
function lastHours(aqd, name) {
  var hourly = aqd.hourly || {};
  var times = hourly.time || [];
  var values = hourly[name] || [];
  var nowKey = String(aqd.current.time || '').slice(0, 13);
  var out = [];
  for (var i = times.length - 1; i >= 0; i--) {
    if (times[i].slice(0, 13) === nowKey) {
      for (var j = i; j >= 0 && out.length < 12; j--) out.push(values[j]);
      break;
    }
  }
  return out;
}

// Returns the AQI, Open-Meteo's own `us_aqi` when the hourly particulates are
// unusable, or null when there is no reading at all (0 would read as GOOD).
function currentAqi(aqd) {
  var cur = aqd && aqd.current;
  if (!cur) return null;
  var pm25 = nowcast(lastHours(aqd, 'pm2_5'));
  var pm10 = nowcast(lastHours(aqd, 'pm10'));
  if (pm25 === null) return isNum(cur.us_aqi) ? Math.round(cur.us_aqi) : null;
  var best = toAqi(pm25, PM25_BANDS, 10);
  if (pm10 !== null) best = Math.max(best, toAqi(pm10, PM10_BANDS, 1));
  for (var i = 0; i < GAS_INDICES.length; i++) {
    var gas = cur[GAS_INDICES[i]];
    if (isNum(gas)) best = Math.max(best, Math.round(gas));
  }
  return best;
}

module.exports = {
  currentAqi: currentAqi, nowcast: nowcast, toAqi: toAqi,
  PM25_BANDS: PM25_BANDS, PM10_BANDS: PM10_BANDS
};
