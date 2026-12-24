// ============================================================================
// Slippy-map arithmetic, the tile cache, and frame composition.
//
// All of the geodesy in this project lives here. The watch never sees a
// latitude: it gets a rectangle of palette indices and a pan offset in pixels.
//
// A "world pixel" is the standard Web Mercator pixel at a given zoom:
// 256 * 2^z across the whole world. The view is a rectangle of world pixels
// centred on (cx, cy); composing a frame means walking that rectangle, reading
// the tile that covers each pixel, and quantizing.
// ============================================================================

var png = require('./png');
var quant = require('./quant');

var TILE = 256;
// What a missing tile paints. Deliberately DARK grey (index 2 in both palettes):
// light grey is common real terrain, so a failed tile would have been invisible.
var VOID_INDEX = 2;

// One layer. The satellite layer was removed after a walk with it: at 200 px across,
// aerial imagery is unreadable however it is quantized, and the tone curve that made
// it merely pretty did not make it useful. Git has both if that judgement changes.
var LAYERS = [
  { name: 'map', minZ: 10, maxZ: 17,
    url: function (z, x, y) { return 'https://tile.opentopomap.org/' + z + '/' + x + '/' + y + '.png'; } }
];

// ------------------------------------------------------------- projection ----
function worldSize(z) { return TILE * Math.pow(2, z); }

function lonToWorldX(lon, z) { return (lon + 180) / 360 * worldSize(z); }
function latToWorldY(lat, z) {
  var s = Math.sin(lat * Math.PI / 180);
  if (s > 0.9999) s = 0.9999; else if (s < -0.9999) s = -0.9999;
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * worldSize(z);
}
function worldXToLon(x, z) { return x / worldSize(z) * 360 - 180; }
function worldYToLat(y, z) {
  var n = Math.PI - 2 * Math.PI * y / worldSize(z);
  return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}
// Centimetres per world pixel — what the watch draws its scale bar from.
function mppCm(lat, z) {
  return Math.round(156543.03392804097 * Math.cos(lat * Math.PI / 180) / Math.pow(2, z) * 100);
}


// ------------------------------------------------------------ declination ----
// The map is drawn true-north-up, the magnetometer points at magnetic north, and in
// the western US those differ by 10-15 degrees - wider than the window the arrow
// calls "aligned". So the phone tells the watch the local declination.
//
// This is the WMM2025 model evaluated at epoch 2027.0 (the middle of its 2025-2029
// life) on a 5-degree grid from 75S to 75N, one byte per cell holding the angle in
// 256ths of a turn, which is why nothing here has to worry about the +-180 seam.
// Measured against the model itself (test_tiles.js replays 400 of its points):
// between 20N and 70N the table is out by a median of 0.21 and at worst 0.54
// degrees, interpolation and byte quantization together; worldwide p95 0.57, worst
// 3.5 near the south magnetic pole. Beyond 75 degrees there is no grid and no
// answer - the field turns too fast there for any table this size.
// Secular drift adds roughly half a degree by 2029. Regenerate from pygeomag with
// the next model.
var DECL_STEP = 5, DECL_LATMAX = 75, DECL_COLS = 73;
var DECL_B64 = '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';
var _decl = null;

function declGrid() {
  if (_decl) return _decl;
  var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var s = DECL_B64, out = new Uint8Array(2263), o = 0, i, bits = 0, acc = 0;
  for (i = 0; i < s.length; i++) {
    var c = A.indexOf(s.charAt(i));
    if (c < 0) continue;                       // '=' padding
    acc = (acc << 6) | c; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 255; }
  }
  _decl = out;
  return out;
}

// Degrees east of true north, or null where the table does not reach.
function declination(lat, lon) {
  if (lat > DECL_LATMAX || lat < -DECL_LATMAX) return null;
  var g = declGrid();
  lon = ((lon + 180) % 360 + 360) % 360 - 180;
  var fi = (lat + DECL_LATMAX) / DECL_STEP, fj = (lon + 180) / DECL_STEP;
  var i = Math.floor(fi), j = Math.floor(fj);
  if (i > 29) i = 29;
  if (j > DECL_COLS - 2) j = DECL_COLS - 2;
  var ti = fi - i, tj = fj - j;
  function at(a, b) { return g[a * DECL_COLS + b] * 360 / 256; }
  // Unwrap against the first corner instead of interpolating on the circle: four
  // cells are never more than half a turn apart, and this keeps it to arithmetic.
  var v00 = at(i, j);
  function near(v) { while (v - v00 > 180) v -= 360; while (v00 - v > 180) v += 360; return v; }
  var v10 = near(at(i + 1, j)), v01 = near(at(i, j + 1)), v11 = near(at(i + 1, j + 1));
  var d = v00 * (1 - ti) * (1 - tj) + v10 * ti * (1 - tj) +
          v01 * (1 - ti) * tj + v11 * ti * tj;
  d = ((d + 180) % 360 + 360) % 360 - 180;
  return d;
}

// ------------------------------------------------------------- tile cache ----
// Decoded tiles are kept as RGB so a re-quantize (layer palette change, dither
// origin change) costs nothing. 256*256*3 = 192 KB each, which is nothing on a
// phone and everything on the watch — one more reason this code runs here.
var cache = {};                     // key -> { rgb, w, h, t }
var order = [];                     // LRU, oldest first
var MAX_TILES = 28;                 // ~5 MB of RGB on the phone; nothing, and it is
                                    // what keeps a pan from touching the network
var inflight = {};
// lastFail tells "no network" ('net') from "the server answered, but not with a
// tile" ('srv'): the watch words the two differently.
var stats = { hits: 0, misses: 0, fetches: 0, fails: 0, lastFail: '' };

// OpenTopoMap is a volunteer server and asks who is calling. The iOS app passes this
// header through; a browser engine (Android) sends its own and would only complain.
var USER_AGENT = 'TouchTopoMap/1.5.2 (Pebble watchapp)';
function identify(xhr) {
  if (typeof navigator !== 'undefined' && navigator.userAgent) return;
  try { xhr.setRequestHeader('User-Agent', USER_AGENT); } catch (e) { }
}

function key(layer, z, x, y) { return layer + '/' + z + '/' + x + '/' + y; }

function touch(k) {
  var i = order.indexOf(k);
  if (i >= 0) order.splice(i, 1);
  order.push(k);
  while (order.length > MAX_TILES) delete cache[order.shift()];
}

function cached(layer, z, x, y) {
  var k = key(layer, z, x, y), c = cache[k];
  if (c) { touch(k); return c; }
  return null;
}

function fetchTile(layer, z, x, y, cb) {
  var k = key(layer, z, x, y);
  if (cache[k]) { stats.hits++; touch(k); cb(null, cache[k]); return; }
  if (inflight[k]) { inflight[k].push(cb); return; }
  inflight[k] = [cb];
  stats.misses++; stats.fetches++;

  var url = LAYERS[layer].url(z, x, y);
  var xhr = new XMLHttpRequest();
  xhr.open('GET', url, true);
  try { xhr.responseType = 'arraybuffer'; } catch (e) { }
  identify(xhr);
  xhr.timeout = 15000;
  function done(err, tile, why) {
    var waiting = inflight[k] || [];
    delete inflight[k];
    if (!err) { cache[k] = tile; touch(k); } else { stats.fails++; stats.lastFail = why || 'srv'; }
    for (var i = 0; i < waiting.length; i++) waiting[i](err, tile);
  }
  xhr.onload = function () {
    var r = xhr.response;
    if (!r || typeof r === 'string') { done('no arraybuffer'); return; }
    var bytes = new Uint8Array(r);
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50) { done('not a PNG'); return; }
    try {
      var img = png.decode(bytes);
      done(null, { rgb: img.rgb, w: img.width, h: img.height });
    } catch (e) { done('decode: ' + e.message); }
  };
  xhr.onerror = function () { done('http ' + xhr.status, null, 'net'); };
  xhr.ontimeout = function () { done('timeout', null, 'net'); };
  xhr.send();
}

// How many of these tiles we do not have. Asked after a fetch round has settled, so
// it describes the view on screen now, not a failure from ten minutes ago.
function missing(layer, z, list) {
  var n = 0;
  for (var i = 0; i < list.length; i++) if (!cache[key(layer, z, list[i].x, list[i].y)]) n++;
  return n;
}

// Every tile the view rectangle touches.
function neededTiles(cx, cy, w, h, step, z) {
  var x0 = Math.round(cx - w * step / 2), y0 = Math.round(cy - h * step / 2);
  var x1 = x0 + w * step - 1, y1 = y0 + h * step - 1;
  var n = Math.pow(2, z), out = [];
  for (var ty = Math.floor(y0 / TILE); ty <= Math.floor(y1 / TILE); ty++) {
    for (var tx = Math.floor(x0 / TILE); tx <= Math.floor(x1 / TILE); tx++) {
      if (ty < 0 || ty >= n) continue;
      out.push({ x: ((tx % n) + n) % n, y: ty });        // wrap east-west, clamp poles
    }
  }
  return out;
}

// Calls back with `complete` false at the deadline if some tiles are still in
// flight, and again with true when they land. One slow tile must not hold the whole
// frame hostage - the network is twelve times the cost of decoding, and a 15 s tile
// timeout would otherwise be a 15 s blank map.
function ensureTiles(layer, z, list, cb, deadlineMs) {
  if (!list.length) { cb(true); return; }
  var left = list.length, early = false, done = false, timer = null;

  if (deadlineMs) {
    timer = setTimeout(function () {
      timer = null;
      if (!done) { early = true; cb(false); }
    }, deadlineMs);
  }
  list.forEach(function (t) {
    fetchTile(layer, z, t.x, t.y, function () {
      if (--left > 0 || done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      cb(true);                      // whether or not the deadline already fired
    });
  });
}

// ----------------------------------------------------------- composition ----
// Walk the view rectangle; for each output pixel read the covering tile and
// quantize. `step` is 1 for a full frame and 2 for the half-resolution preview,
// so the same call produces both.
function composeIndices(layer, z, cx, cy, w, h, step, pal, out) {
  if (!out) out = new Uint8Array(w * h);
  var x0 = Math.round(cx - w * step / 2), y0 = Math.round(cy - h * step / 2);
  var n = Math.pow(2, z) * TILE;
  var i = 0, curTx = -1, curTy = -1, cur = null;

  for (var yy = 0; yy < h; yy++) {
    var wy = y0 + yy * step;
    for (var xx = 0; xx < w; xx++, i++) {
      var wx = x0 + xx * step;
      var mx = ((wx % n) + n) % n;
      if (wy < 0 || wy >= n) { out[i] = VOID_INDEX; continue; }
      var tx = (mx / TILE) | 0, ty = (wy / TILE) | 0;
      if (tx !== curTx || ty !== curTy) {
        cur = cached(layer, z, tx, ty); curTx = tx; curTy = ty;
      }
      if (!cur) { out[i] = VOID_INDEX; continue; }
      var o = (((wy & 255) * TILE) + (mx & 255)) * 3;
      out[i] = quant.sample(pal, cur.rgb[o], cur.rgb[o + 1], cur.rgb[o + 2], wx, wy);
    }
  }
  return out;
}

module.exports = {
  TILE: TILE, LAYERS: LAYERS, VOID_INDEX: VOID_INDEX, stats: stats,
  lonToWorldX: lonToWorldX, latToWorldY: latToWorldY,
  worldXToLon: worldXToLon, worldYToLat: worldYToLat, mppCm: mppCm,
  neededTiles: neededTiles, ensureTiles: ensureTiles, fetchTile: fetchTile,
  declination: declination, missing: missing,
  composeIndices: composeIndices,
  cacheSize: function () { return order.length; },
  clearCache: function () { cache = {}; order = []; }
};
