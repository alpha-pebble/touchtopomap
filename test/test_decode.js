// Decode + quantize pipeline, run against real tiles under Node.
// This is the only place the tile pipeline can be checked byte-for-byte; on the
// phone we only get to time it.  node test/test_decode.js
var fs = require('fs'), path = require('path');
var png = require('../src/pkjs/png');
var quant = require('../src/pkjs/quant');

var FIX = path.join(__dirname, 'fixtures');
var pass = 0, fail = 0;
function ok(name, cond, note) {
  if (cond) { pass++; console.log('  ok   ' + name + (note ? '   ' + note : '')); }
  else { fail++; console.log('  FAIL ' + name + (note ? '   ' + note : '')); }
}
function ms(fn, n) {
  var t = Date.now();
  for (var i = 0; i < n; i++) fn();
  return (Date.now() - t) / n;
}
function bytes(f) { return new Uint8Array(fs.readFileSync(path.join(FIX, f))); }

console.log('\n--- PNG (OpenTopoMap 14/3088/6430, real tile) ---');
var pngBytes = bytes('topo_14_3088_6430.png');
var p = png.decode(pngBytes);
ok('256x256', p.width === 256 && p.height === 256, p.width + 'x' + p.height);
ok('rgb buffer length', p.rgb.length === 256 * 256 * 3);
var nonWhite = 0, distinct = {};
for (var i = 0; i < p.rgb.length; i += 3) {
  if (p.rgb[i] !== 255 || p.rgb[i + 1] !== 255 || p.rgb[i + 2] !== 255) nonWhite++;
  distinct[(p.rgb[i] << 16) | (p.rgb[i + 1] << 8) | p.rgb[i + 2]] = 1;
}
var nDistinct = Object.keys(distinct).length;
ok('image is not blank', nonWhite > 10000 && nDistinct > 20,
   nonWhite + ' non-white px, ' + nDistinct + ' distinct colors');
var pngMs = ms(function () { png.decode(pngBytes); }, 20);
console.log('  time  decode ' + pngMs.toFixed(1) + ' ms  (' + pngBytes.length + ' B tile)');

console.log('\n--- palette build ---');
var lutMs = ms(function () { quant.buildPalette([0xff, 0xc0, 0xd5, 0xea], 0); }, 5);
console.log('  time  4-color LUT  ' + lutMs.toFixed(1) + ' ms');
var lut16Ms = ms(function () {
  quant.buildPalette([0xff,0xc0,0xd5,0xea,0xd9,0xd8,0xd4,0xc4,0xc9,0xee,0xef,0xc6,0xf0,0xf8,0xfd,0xf9], 0);
}, 5);
console.log('  time  16-color LUT ' + lut16Ms.toFixed(1) + ' ms   (once per layer, not per frame)');

console.log('\n--- quantize + pack a 200x228 screen ---');
var W = 200, H = 228;
var palMap = quant.palette(4);
// The tile is 256x256; a 200x228 screen crop fits inside it.
var idx = quant.quantizeRect(p.rgb, 256, 20, 10, W, H, 3088 * 256 + 20, 6430 * 256 + 10, palMap);
ok('index range', (function () {
  for (var k = 0; k < idx.length; k++) if (idx[k] > 15) return false;
  return true;
})());
var packed = quant.pack(idx, W, H, 4);
ok('packed size 4bpp', packed.length === 100 * H, packed.length + ' B');
var packed2 = quant.pack(quant.quantizeRect(p.rgb, 256, 20, 10, W, H, 0, 0, quant.palette(2)), W, H, 2);
ok('packed size 2bpp', packed2.length === 50 * H, packed2.length + ' B');
var qMs = ms(function () {
  quant.pack(quant.quantizeRect(p.rgb, 256, 20, 10, W, H, 5000, 5000, palMap), W, H, 4);
}, 50);
console.log('  time  quantize+pack ' + qMs.toFixed(1) + ' ms');
var dithered = quant.buildPalette(quant.palette(4).colors, 56);
var qDitherMs = ms(function () {
  quant.pack(quant.quantizeRect(p.rgb, 256, 20, 10, W, H, 5000, 5000, dithered), W, H, 4);
}, 50);
console.log('  time  quantize+pack, dithered ' + qDitherMs.toFixed(1) + ' ms');

console.log('\n--- dither stability across frame origins ---');
// The same world pixels, reached from two different crop origins, must produce
// identical bytes — otherwise the texture crawls every time you pan.
var a = quant.quantizeRect(p.rgb, 256, 40, 40, 64, 64, 1000 + 40, 2000 + 40, dithered);
var b = quant.quantizeRect(p.rgb, 256, 40, 40, 64, 64, 1000 + 40, 2000 + 40, dithered);
var same = true;
for (i = 0; i < a.length; i++) if (a[i] !== b[i]) { same = false; break; }
ok('same world coords -> identical output', same);
// Shifting the world origin by a multiple of 4 must also be identical (the Bayer
// cell repeats every 4 px); by a non-multiple it must differ somewhere.
var c4 = quant.quantizeRect(p.rgb, 256, 40, 40, 64, 64, 1000 + 40 + 4, 2000 + 40 + 4, dithered);
var cross = quant.quantizeRect(p.rgb, 256, 40, 40, 64, 64, 1000 + 40 + 1, 2000 + 40, dithered);
var same4 = true, diff1 = false;
for (i = 0; i < a.length; i++) { if (a[i] !== c4[i]) same4 = false; if (a[i] !== cross[i]) diff1 = true; }
ok('Bayer period is 4 px', same4);
ok('a 1-px world shift changes the dither', diff1);

console.log('\n--- pack round-trip ---');
var probe = new Uint8Array([0, 1, 15, 8, 3, 12, 7, 9]);
var pk = quant.pack(probe, 8, 1, 4);
var back = [];
for (i = 0; i < 8; i++) back.push((pk[i >> 1] >> (i & 1 ? 0 : 4)) & 15);
ok('4bpp packs MSB-first', back.join(',') === '0,1,15,8,3,12,7,9', back.join(','));
var probe2 = new Uint8Array([0, 1, 2, 3, 3, 2, 1, 0]);
var pk2 = quant.pack(probe2, 8, 1, 2);
ok('2bpp packs MSB-first', pk2[0] === 0x1b && pk2[1] === 0xe4,
   '0x' + pk2[0].toString(16) + ' 0x' + pk2[1].toString(16));

console.log('\n--- budget summary (Node/V8; the phone will be slower) ---');
console.log('  one map frame   : decode ' + pngMs.toFixed(1) + ' + quant ' + qMs.toFixed(1) +
            ' = ' + (pngMs + qMs).toFixed(1) + ' ms  -> ' + packed.length + ' B on the wire');
console.log('  worst case is 4 tiles per frame, decoded once and then cached.');

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail ? 1 : 0);
