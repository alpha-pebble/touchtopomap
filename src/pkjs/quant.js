// ============================================================================
// Palette, quantization and packing — the step that turns decoded tile pixels
// into the bytes the watch blits straight to its framebuffer.
//
// Every palette entry is one of the 64 colors the display can actually show
// (2 bits per channel), so a Pebble color byte is 0b11rrggbb and its RGB is
// (r*85, g*85, b*85) — the byte is a GColor8, alpha bits set, so the watch can
// drop it straight into the framebuffer. Quantization goes through a 5-5-5 lookup table built once
// per palette: one table read per pixel instead of 16 distance computations.
//
// Dithering is ordered 4x4 Bayer keyed to WORLD pixel coordinates, so the same
// patch of ground dithers identically no matter where the frame boundary fell —
// pan the map and the texture stays put instead of crawling.
// Dither is OFF for the map: it is line art with flat fills, and dithering only
// fuzzes 1-px contours and text. It stays in the code because it is what made the
// satellite layer readable, and that layer may yet come back (git history has the
// tone curve that went with it).
// ============================================================================

function c(r, g, b) { return 0xc0 | (r << 4) | (g << 2) | b; }  // GColor8: 11rrggbb

// 16-color palettes. Order is arbitrary; index 0 is what unknown/missing pixels
// get painted with, so keep it a neutral background.
var P16_MAP = [
  c(3,3,3), c(0,0,0), c(1,1,1), c(2,2,2),
  c(2,1,1), c(2,1,0), c(1,1,0), c(0,1,0),
  c(1,2,1), c(2,3,2), c(2,3,3), c(0,1,2),
  c(3,0,0), c(3,2,0), c(3,3,1), c(3,2,2)
];
// 4-color fallback, used only if the link turns out to be too slow for 4bpp.
var P4_MAP = [c(3,3,3), c(0,0,0), c(2,2,2), c(1,2,3)];

var BAYER = [
   0,  8,  2, 10,
  12,  4, 14,  6,
   3, 11,  1,  9,
  15,  7, 13,  5
];

function chan(v) { return v * 85; }

// Build { colors, lut } for a palette. The LUT maps a 5-5-5 RGB cell to the
// nearest palette index, weighted 2/4/3 for r/g/b (green carries most of the
// perceived luminance).
function buildPalette(colors, spread) {
  var n = colors.length;
  var pr = new Int32Array(n), pg = new Int32Array(n), pb = new Int32Array(n);
  for (var i = 0; i < n; i++) {
    pr[i] = chan((colors[i] >> 4) & 3);
    pg[i] = chan((colors[i] >> 2) & 3);
    pb[i] = chan(colors[i] & 3);
  }
  var lut = new Uint8Array(32768);
  for (var r5 = 0; r5 < 32; r5++) {
    var r = (r5 << 3) | (r5 >> 2);
    for (var g5 = 0; g5 < 32; g5++) {
      var g = (g5 << 3) | (g5 >> 2);
      for (var b5 = 0; b5 < 32; b5++) {
        var b = (b5 << 3) | (b5 >> 2);
        var best = 0, bestD = 0x7fffffff;
        for (i = 0; i < n; i++) {
          var dr = r - pr[i], dg = g - pg[i], db = b - pb[i];
          var d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
          if (d < bestD) { bestD = d; best = i; }
        }
        lut[(r5 << 10) | (g5 << 5) | b5] = best;
      }
    }
  }
  return { colors: colors, lut: lut, spread: spread | 0, bpp: n === 4 ? 2 : 4 };
}

var _cache = {};
function palette(bpp) {
  if (!_cache[bpp]) _cache[bpp] = buildPalette(bpp === 2 ? P4_MAP : P16_MAP, 0);
  return _cache[bpp];
}

// Quantize a w*h rectangle out of an RGB buffer into palette indices.
// worldX/worldY are the world-pixel coordinates of the rectangle's top-left
// corner — they key the dither, and nothing else.
function quantizeRect(rgb, srcW, sx, sy, w, h, worldX, worldY, pal, out) {
  if (!out) out = new Uint8Array(w * h);
  var lut = pal.lut, spread = pal.spread, half = spread >> 1;
  var i = 0;
  for (var y = 0; y < h; y++) {
    var o = ((sy + y) * srcW + sx) * 3;
    var brow = ((worldY + y) & 3) << 2;
    for (var x = 0; x < w; x++, o += 3, i++) {
      var r = rgb[o], g = rgb[o + 1], b = rgb[o + 2];
      if (spread) {
        var d = ((BAYER[brow | ((worldX + x) & 3)] * spread) >> 4) - half;
        r += d; if (r < 0) r = 0; else if (r > 255) r = 255;
        g += d; if (g < 0) g = 0; else if (g > 255) g = 255;
        b += d; if (b < 0) b = 0; else if (b > 255) b = 255;
      }
      out[i] = lut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
    }
  }
  return out;
}

// One pixel, dithered by its WORLD coordinates. Composition walks tiles rather
// than a contiguous rectangle, so it needs the per-pixel form; test_decode.js
// checks that this and quantizeRect() never disagree.
function sample(pal, r, g, b, wx, wy) {
  var spread = pal.spread;
  if (spread) {
    var d = ((BAYER[((wy & 3) << 2) | (wx & 3)] * spread) >> 4) - (spread >> 1);
    r += d; if (r < 0) r = 0; else if (r > 255) r = 255;
    g += d; if (g < 0) g = 0; else if (g > 255) g = 255;
    b += d; if (b < 0) b = 0; else if (b > 255) b = 255;
  }
  return pal.lut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
}

// Pack indices into the wire format: 4bpp = 2 px/byte, 2bpp = 4 px/byte, the
// leftmost pixel in the most significant bits. Rows are byte-aligned so the
// watch can address any row with a single multiply.
function pack(indices, w, h, bpp) {
  var perByte = 8 / bpp;
  var rowBytes = Math.ceil(w / perByte);
  var out = new Uint8Array(rowBytes * h);
  for (var y = 0; y < h; y++) {
    var src = y * w, dst = y * rowBytes;
    for (var x = 0; x < w; x++) {
      var shift = 8 - bpp - ((x % perByte) * bpp);
      out[dst + ((x / perByte) | 0)] |= (indices[src + x] & ((1 << bpp) - 1)) << shift;
    }
  }
  return out;
}

module.exports = {
  palette: palette, buildPalette: buildPalette,
  quantizeRect: quantizeRect, sample: sample, pack: pack,
  rowBytes: function (w, bpp) { return Math.ceil(w / (8 / bpp)); }
};
