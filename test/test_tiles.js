// The map arithmetic and frame composition, against the committed tiles.
// Everything the watch cannot check is checked here.  node test/test_tiles.js
var fs = require('fs'), path = require('path');
var FIX = path.join(__dirname, 'fixtures');

// Serve the fixtures instead of the network, before tiles.js is loaded. Setting
// stallNext parks one request so the deadline path can be exercised.
var stallNext = false, stalled = [];
global.XMLHttpRequest = function () {
  this.open = function (m, url) { this._url = url; };
  this.send = function () {
    var self = this;
    var f = 'topo_14_3088_6430.png';
    var buf = fs.readFileSync(path.join(FIX, f));
    var deliver = function () {
      self.status = 200;
      self.response = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      if (self.onload) self.onload();
    };
    if (stallNext) { stallNext = false; stalled.push(deliver); return; }
    setTimeout(deliver, 0);
  };
};

var tiles = require('../src/pkjs/tiles');
var quant = require('../src/pkjs/quant');

var pass = 0, fail = 0;
function ok(name, cond, note) {
  if (cond) { pass++; console.log('  ok   ' + name + (note ? '   ' + note : '')); }
  else { fail++; console.log('  FAIL ' + name + (note ? '   ' + note : '')); }
}

console.log('\n--- projection ---');
// The Grand Canyon fixture: 14/3088/6430 must be the tile containing it.
var LAT = 36.06, LON = -112.14, Z = 14;
var cx = tiles.lonToWorldX(LON, Z), cy = tiles.latToWorldY(LAT, Z);
ok('fixture point lands in tile 3088/6430',
   Math.floor(cx / 256) === 3088 && Math.floor(cy / 256) === 6430,
   Math.floor(cx / 256) + '/' + Math.floor(cy / 256));
ok('world x round-trips', Math.abs(tiles.worldXToLon(cx, Z) - LON) < 1e-9);
ok('world y round-trips', Math.abs(tiles.worldYToLat(cy, Z) - LAT) < 1e-9);
// Scale: at z14 and this latitude a pixel is a bit under 8 m.
var mpp = tiles.mppCm(LAT, Z) / 100;
ok('metres per pixel is sane at z14', mpp > 7 && mpp < 8, mpp.toFixed(2) + ' m');
ok('one zoom level halves it',
   Math.abs(tiles.mppCm(LAT, Z + 1) * 2 - tiles.mppCm(LAT, Z)) <= 2);
// 200x228 at ~7.7 m/px is about 1.5 x 1.75 km on the wrist.
ok('a screen covers a sensible area', (200 * mpp) > 1400 && (200 * mpp) < 1600,
   Math.round(200 * mpp) + ' m across');

console.log('\n--- tile coverage ---');
var need = tiles.neededTiles(cx, cy, 200, 228, 1, Z);
ok('a screen needs at most 4 tiles', need.length >= 1 && need.length <= 4, need.length + ' tiles');
var big = tiles.neededTiles(cx, cy, 400, 456, 1, Z);
ok('the prefetch ring is bigger', big.length > need.length, big.length + ' tiles');
// A view centred exactly on a tile corner must need all four neighbours.
var corner = tiles.neededTiles(3088 * 256, 6430 * 256, 200, 228, 1, Z);
ok('a corner view needs 4 tiles', corner.length === 4, corner.length + '');
// Half-resolution covers the same ground with half the pixels.
var half = tiles.neededTiles(cx, cy, 100, 114, 2, Z);
ok('half-res covers the same tiles', half.length === need.length,
   half.length + ' vs ' + need.length);

console.log('\n--- composition (real tiles) ---');
var pal = quant.palette(4);
// Cold cache: every pixel must be the void colour, not stale or random data.
// (Counting void pixels in a *loaded* frame proves nothing — the void index is
// also a real colour, which is the point of making it a dark grey nobody
// mistakes for terrain.)
var cold = tiles.composeIndices(0, Z, cx, cy, 200, 228, 1, pal);
var allVoid = true;
for (var ci = 0; ci < cold.length; ci++) if (cold[ci] !== tiles.VOID_INDEX) { allVoid = false; break; }
ok('an uncached view composes entirely as void', allVoid);

tiles.ensureTiles(0, Z, need, function () {
  var idx = tiles.composeIndices(0, Z, cx, cy, 200, 228, 1, pal);
  ok('frame is fully sized', idx.length === 200 * 228);
  ok('every tile loaded', tiles.stats.fails === 0 && tiles.cacheSize() >= need.length,
     tiles.cacheSize() + ' cached, ' + tiles.stats.fails + ' failures');
  var hist = {};
  for (var i = 0; i < idx.length; i++) hist[idx[i]] = 1;
  ok('more than one colour survives quantization', Object.keys(hist).length > 3,
     Object.keys(hist).length + ' colours');

  // Pan by exactly 50 px: the overlapping 150 columns must be identical pixels.
  var idx2 = tiles.composeIndices(0, Z, cx + 50, cy, 200, 228, 1, pal);
  var same = true;
  for (var y = 0; y < 228 && same; y++)
    for (var x = 0; x < 150; x++)
      if (idx[y * 200 + x + 50] !== idx2[y * 200 + x]) { same = false; break; }
  ok('panning 50 px reuses the same pixels exactly', same);

  // Half-resolution must sample every second pixel of the same view.
  var hidx = tiles.composeIndices(0, Z, cx, cy, 100, 114, 2, pal);
  ok('half-res frame is a quarter of the pixels', hidx.length === 100 * 114);
  var agree = 0;
  for (var j = 0; j < 114; j++)
    for (var i2 = 0; i2 < 100; i2++)
      if (hidx[j * 100 + i2] === idx[(j * 2) * 200 + i2 * 2]) agree++;
  ok('half-res matches every second full-res pixel', agree === 100 * 114,
     agree + '/' + (100 * 114));

  console.log('\n--- magnetic declination ---');
  // 400 points straight out of the WMM2025 model at the same epoch the table was
  // built for. The table is a 5-degree grid, so this measures what interpolating it
  // costs - the claim in tiles.js is a median of 0.02 and a worst case of 0.46
  // degrees between 20N and 70N, and it has to keep being true.
  var ref = JSON.parse(fs.readFileSync(path.join(FIX, 'declination_ref.json'), 'utf8'));
  var errs = [], band = [];
  ref.forEach(function (r) {
    var got = tiles.declination(r[0], r[1]);
    var e = Math.abs(got - r[2]);
    if (e > 180) e = 360 - e;
    errs.push(e);
    if (r[0] >= 20 && r[0] <= 70) band.push(e);
  });
  errs.sort(function (a, b) { return a - b; });
  band.sort(function (a, b) { return a - b; });
  ok('every sample gets an answer', errs.length === ref.length, ref.length + ' points');
  ok('within a degree where people walk (20N-70N)', band[band.length - 1] < 1.0,
     'worst ' + band[band.length - 1].toFixed(2) + ', median ' + band[band.length >> 1].toFixed(2));
  ok('worldwide 95th percentile under a degree', errs[Math.floor(errs.length * 0.95)] < 1.0,
     'p95 ' + errs[Math.floor(errs.length * 0.95)].toFixed(2) +
     ', worst ' + errs[errs.length - 1].toFixed(2));
  ok('known places come out right',
     Math.abs(tiles.declination(37.77, -122.42) - 12.7) < 1 &&
     Math.abs(tiles.declination(40.71, -74.01) + 12.0) < 1,
     'SF ' + tiles.declination(37.77, -122.42).toFixed(1) +
     ', NY ' + tiles.declination(40.71, -74.01).toFixed(1));
  ok('no answer past the table edge', tiles.declination(80, 10) === null &&
     tiles.declination(-80, 10) === null);
  ok('the seam at 180 degrees does not average to zero',
     Math.abs(tiles.declination(60, 179.9) - tiles.declination(60, -179.9)) < 2,
     tiles.declination(60, 179.9).toFixed(1) + ' vs ' + tiles.declination(60, -179.9).toFixed(1));

  console.log('\n--- there is exactly one layer ---');
  ok('the satellite and grid layers are gone', tiles.LAYERS.length === 1 &&
     tiles.LAYERS[0].name === 'map', tiles.LAYERS.map(function (l) { return l.name; }).join(','));

  (function () {
    console.log('\n--- a slow tile must not hold the frame ---');
    // One tile that never answers: the deadline has to produce a frame anyway, and
    // the late arrival has to produce a second one.
    tiles.clearCache();
    stallNext = true;
    var calls = [];
    tiles.ensureTiles(0, Z, tiles.neededTiles(cx, cy, 200, 228, 1, Z),
                      function (complete) { calls.push(complete); }, 120);
    setTimeout(function () {
      ok('the deadline produces a frame without the slow tile',
         calls.length === 1 && calls[0] === false, JSON.stringify(calls));
      while (stalled.length) stalled.shift()();
      setTimeout(function () {
        ok('and the late tile produces a second, complete one',
           calls.length === 2 && calls[1] === true, JSON.stringify(calls));

        console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
        process.exit(fail ? 1 : 0);
      }, 120);
    }, 260);
  })();
});
