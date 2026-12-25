#!/usr/bin/env node
// Runs the shipped src/pkjs/index.js against a fake phone on a virtual clock and
// checks that weather still reaches the watch when something around it fails.
//
//   node tools/test_weather_fetch.js
//
// The fake XMLHttpRequest ignores `timeout`, because the Pebble phone app does
// too: a request only ends when the server answers or the script gives up.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PKJS = path.join(__dirname, '..', 'src', 'pkjs');
const SOURCE = fs.readFileSync(path.join(PKJS, 'index.js'), 'utf8');
const START = Date.UTC(2026, 10, 16, 12, 0, 0);
const HANG = 'hang';

function forecast() {
  const times = [];
  for (let d = 16; d < 21; d++) {
    for (let h = 0; h < 24; h++) {
      times.push('2026-11-' + d + 'T' + (h < 10 ? '0' : '') + h + ':00');
    }
  }
  const hourly = (v) => times.map(() => v);
  const daily = (v) => [v, v, v, v, v];
  return {
    utc_offset_seconds: 0,
    current: { time: '2026-11-16T12:00', temperature_2m: 50, apparent_temperature: 48,
      relative_humidity_2m: 60, dew_point_2m: 40, weather_code: 1,
      wind_speed_10m: 5, wind_direction_10m: 90, uv_index: 2 },
    hourly: { time: times, temperature_2m: hourly(50), weather_code: hourly(1),
      precipitation_probability: hourly(10), wind_speed_10m: hourly(5),
      wind_direction_10m: hourly(90), precipitation: hourly(0), uv_index: hourly(1) },
    daily: { time: [16, 17, 18, 19, 20].map((d) => '2026-11-' + d), weather_code: daily(1),
      temperature_2m_max: daily(55), temperature_2m_min: daily(40),
      precipitation_probability_max: daily(10), uv_index_max: daily(3),
      sunrise: daily('2026-11-16T07:00'), sunset: daily('2026-11-16T17:00') }
  };
}

// opts: servers {name: HANG | HTTP status}, storage, nacks (weather sends to refuse),
// noLocation (the phone refuses or cannot find its position)
function launch(opts) {
  let now = START;
  let timers = [];
  let nextId = 1;
  const later = (fn, ms) => { timers.push({ id: nextId, at: now + (ms || 0), fn }); return nextId++; };
  const storage = Object.assign({}, opts.storage);
  const servers = opts.servers || {};
  const handlers = {};
  const weather = [];   // {after, msg} for each payload the watch accepted
  const forecastUrls = [];
  let nacks = opts.nacks || 0;
  let weatherSends = 0;

  const answers = {
    forecast: forecast,
    air: () => ({ current: { us_aqi: 42, pm2_5: 5, pm10: 9, ozone: 30, nitrogen_dioxide: 4 } }),
    geocode: () => ({ city: 'Davenport' }),
    other: () => ({ level: 1 })
  };
  function serverFor(url) {
    if (url.indexOf('air-quality') >= 0) return 'air';
    if (url.indexOf('open-meteo') >= 0) return 'forecast';
    if (url.indexOf('bigdatacloud') >= 0) return 'geocode';
    return 'other';
  }
  function XHR() {}
  XHR.prototype.open = function(method, url) { this.url = url; };
  XHR.prototype.setRequestHeader = function() {};
  XHR.prototype.abort = function() { this.dead = true; if (this.onabort) this.onabort(); };
  XHR.prototype.send = function() {
    const name = serverFor(this.url);
    if (name === 'forecast') forecastUrls.push(this.url);
    if (servers[name] === HANG) return;
    later(() => {
      if (this.dead) return;
      const bad = servers[name] || (/NaN/.test(this.url) ? 400 : 0);
      this.status = bad || 200;
      this.responseText = JSON.stringify(bad ? { error: true } : answers[name]());
      this.onload();
    }, 300);
  };

  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(now); }
    static now() { return now; }
  }
  const Pebble = {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    getAccountToken: () => 'token',
    getActiveWatchInfo: () => ({ platform: 'emery' }),
    sendAppMessage: (msg, ok, fail) => {
      const isWeather = msg.Temp !== undefined;
      if (isWeather) weatherSends++;
      later(() => {
        if (isWeather && nacks > 0) { nacks--; if (fail) fail({ error: 'nack' }); return; }
        if (isWeather) weather.push({ after: now - START, msg });
        if (ok) ok();
      }, 50);
    }
  };
  const sandbox = {
    Pebble, XMLHttpRequest: XHR, Date: FakeDate, Math, JSON,
    console: { log: () => {} },
    setTimeout: later,
    clearTimeout: (id) => { timers = timers.filter((t) => t.id !== id); },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; }
    },
    navigator: { geolocation: { getCurrentPosition: (ok, fail) =>
      later(() => (opts.noLocation ? fail({ message: 'denied' }) :
        ok({ coords: { latitude: 41.52, longitude: -90.57 } })), 100) } },
    module: { exports: {} },
    require: (name) => {
      if (name === './secrets' || name === './secrets.js') return {};
      if (name.charAt(0) === '.') return require(path.join(PKJS, name));
      return function Clay() { this.registerComponent = () => {}; };   // @rebble/clay
    }
  };
  sandbox.window = sandbox;
  vm.runInNewContext(SOURCE, sandbox, { filename: 'index.js' });
  handlers.ready();
  // The watch's own request, 750ms after it opens. Like prv_initial_refresh in
  // comm.c, it is skipped when fresh weather has already arrived.
  if (!opts.noSentinel) {
    later(() => {
      if (weather.length) return;
      handlers.appmessage({ payload: { LastUpdated: 1, ClockIs24h: opts.clock24h ? 1 : 0 } });
    }, 750);
  }

  // 28s: what a background launch gets before the watch gives up on it.
  const end = START + 28000;
  for (;;) {
    timers.sort((a, b) => a.at - b.at || a.id - b.id);
    if (!timers.length || timers[0].at > end) break;
    const t = timers.shift();
    now = t.at;
    t.fn();
  }
  return { weather, forecastUrls, storage, weatherSends };
}

let failed = 0;
function check(name, result, ok) {
  const first = result.weather[0];
  if (!ok) failed++;
  console.log((ok ? 'ok    ' : 'FAIL  ') + name + ' (' +
    (first ? 'weather after ' + (first.after / 1000).toFixed(2) + 's' : 'no weather') + ')');
}
const within = (r, ms) => r.weather.length > 0 && r.weather[0].after <= ms;

let r = launch({});
check('everything works, fetched once', r,
  within(r, 2000) && r.weather.length === 1 && r.weather[0].msg.AQI === 42 &&
  r.weather[0].msg.LocationName === 'Davenport');

r = launch({ clock24h: true });
check('first launch on a 24-hour watch', r,
  within(r, 2000) && r.weather.length === 1 && r.weather[0].msg.Hour1Label === '13');

r = launch({ noSentinel: true });
check('watch request is lost, phone fetches on its own', r, within(r, 2000));

// 10s is the watch's cold-start wait (COLD_START_TIMEOUT_MS in refresh_sheet.c).
r = launch({ servers: { geocode: HANG } });
check('city-name server never answers', r, within(r, 10000) && r.weather[0].msg.AQI === 42);

r = launch({ servers: { air: HANG } });
check('air-quality server never answers', r, within(r, 10000) && r.weather[0].msg.AQI === undefined);

r = launch({ servers: { air: HANG, geocode: HANG } });
check('neither optional server answers', r, within(r, 10000));

r = launch({ servers: { air: 500, geocode: 500 } });
check('both optional servers return errors', r, within(r, 2000));

r = launch({ nacks: 1 });
check('watch refuses the first message', r, within(r, 10000));

r = launch({ nacks: 99 });
check('watch refuses every message: gives up, not marked fresh', r,
  r.weather.length === 0 && r.storage.lastFetchAt === undefined && r.weatherSends <= 6);

r = launch({ storage: { locationOverride: 'Davenport, IA' } });
check('location override is a town name, falls back to GPS', r,
  within(r, 2000) && r.forecastUrls[0].indexOf('latitude=41.52') > 0);

r = launch({ storage: { locationOverride: ' 51.5, -0.12 ' } });
check('valid location override is used', r,
  within(r, 2000) && r.forecastUrls[0].indexOf('latitude=51.5&longitude=-0.12') > 0);

r = launch({ noSentinel: true, storage: { lastFetchAt: String(START + 30 * 86400000) } });
check('last fetch is stamped in the future', r, within(r, 2000));

r = launch({ noSentinel: true, storage: { lastFetchAt: String(START - 60000) } });
check('fetched a minute ago, no refetch', r, r.weather.length === 0);

r = launch({ servers: { forecast: HANG } });
check('forecast server never answers: nothing sent', r,
  r.weather.length === 0 && r.storage.lastFetchAt === undefined);

r = launch({});
check('phone position is remembered', r, r.storage.lastKnownCoords === '41.52,-90.57');

r = launch({ noLocation: true, storage: { lastKnownCoords: '41.52,-90.57' } });
check('location refused: last known position is used', r,
  within(r, 2000) && r.forecastUrls[0].indexOf('latitude=41.52&longitude=-90.57') > 0);

r = launch({ noLocation: true });
check('location refused, none known: nothing fetched', r,
  r.weather.length === 0 && r.forecastUrls.length === 0 && r.storage.lastFetchAt === undefined);

console.log(failed ? failed + ' failed' : 'all passed');
process.exit(failed ? 1 : 0);
