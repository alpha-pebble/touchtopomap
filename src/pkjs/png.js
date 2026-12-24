// ============================================================================
// PNG reader for the tile pipeline. Pure ES5 + typed arrays — no canvas, no DOM,
// which is the whole point: PebbleKit JS has neither.
//
// Handles what tile servers actually emit: non-interlaced 8-bit truecolor
// (RGB/RGBA), palette (1/2/4/8 bit) and grayscale (1/2/4/8/16 bit).
// Adam7 interlacing is rejected outright rather than half-supported — no tile
// server produces it, and a silent wrong answer is worse than an error.
// ============================================================================

var inflate = require('./inflate');

function u32(b, i) {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

var CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// -> { width, height, rgb: Uint8Array(width*height*3) }
function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 ||
      buf[2] !== 0x4e || buf[3] !== 0x47) throw new Error('png: bad signature');

  var w = 0, h = 0, depth = 0, color = 0, interlace = 0;
  var plte = null, trns = null, idat = [], idatLen = 0;

  var p = 8;
  while (p + 8 <= buf.length) {
    var len = u32(buf, p);
    var type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
    var at = p + 8;
    if (type === 'IHDR') {
      w = u32(buf, at); h = u32(buf, at + 4);
      depth = buf[at + 8]; color = buf[at + 9]; interlace = buf[at + 12];
    } else if (type === 'PLTE') {
      plte = buf.subarray(at, at + len);
    } else if (type === 'tRNS') {
      trns = buf.subarray(at, at + len);
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(at, at + len)); idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    p = at + len + 4;            // + CRC
  }

  if (!w || !h) throw new Error('png: no IHDR');
  if (interlace) throw new Error('png: interlaced (Adam7) not supported');
  if (!idatLen) throw new Error('png: no IDAT');
  var ch = CHANNELS[color];
  if (!ch) throw new Error('png: color type ' + color);
  if (color === 3 && !plte) throw new Error('png: palette image without PLTE');

  // one contiguous deflate stream, minus the 2-byte zlib header
  var z = new Uint8Array(idatLen), o = 0, i;
  for (i = 0; i < idat.length; i++) { z.set(idat[i], o); o += idat[i].length; }

  var bpl = ch * depth;                          // bits per pixel
  var rowBytes = (w * bpl + 7) >> 3;
  var raw = new Uint8Array((rowBytes + 1) * h);
  inflate(z.subarray(2), raw);

  unfilter(raw, w, h, rowBytes, Math.max(1, bpl >> 3));

  return { width: w, height: h,
           rgb: toRgb(raw, w, h, rowBytes, depth, color, plte),
           hasAlpha: (color === 4 || color === 6 || !!trns) };
}

// In-place, row by row. `raw` still carries one filter byte in front of each row.
function unfilter(raw, w, h, rowBytes, bpp) {
  var stride = rowBytes + 1;
  for (var y = 0; y < h; y++) {
    var f = raw[y * stride];
    var r = y * stride + 1;                       // this row's first data byte
    var u = r - stride;                           // same byte one row up
    var x, a, b, c, pa, pb, pc, pr;
    switch (f) {
      case 0: break;
      case 1:
        for (x = bpp; x < rowBytes; x++) raw[r + x] = (raw[r + x] + raw[r + x - bpp]) & 255;
        break;
      case 2:
        if (y) for (x = 0; x < rowBytes; x++) raw[r + x] = (raw[r + x] + raw[u + x]) & 255;
        break;
      case 3:
        for (x = 0; x < rowBytes; x++) {
          a = x >= bpp ? raw[r + x - bpp] : 0;
          b = y ? raw[u + x] : 0;
          raw[r + x] = (raw[r + x] + ((a + b) >> 1)) & 255;
        }
        break;
      case 4:
        for (x = 0; x < rowBytes; x++) {
          a = x >= bpp ? raw[r + x - bpp] : 0;
          b = y ? raw[u + x] : 0;
          c = (y && x >= bpp) ? raw[u + x - bpp] : 0;
          pr = a + b - c;
          pa = pr > a ? pr - a : a - pr;
          pb = pr > b ? pr - b : b - pr;
          pc = pr > c ? pr - c : c - pr;
          raw[r + x] = (raw[r + x] + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c))) & 255;
        }
        break;
      default: throw new Error('png: filter ' + f + ' on row ' + y);
    }
  }
}

function toRgb(raw, w, h, rowBytes, depth, color, plte) {
  var out = new Uint8Array(w * h * 3);
  var stride = rowBytes + 1;
  var maxv = (1 << depth) - 1;
  var x, y, v, o, r;

  for (y = 0; y < h; y++) {
    r = y * stride + 1;
    o = y * w * 3;
    for (x = 0; x < w; x++, o += 3) {
      if (depth === 8 || depth === 16) {
        var step = depth === 16 ? 2 : 1;          // 16-bit: keep the high byte
        var px = r + x * (CHANNELS[color] * step);
        if (color === 3) {
          v = raw[px] * 3;
          out[o] = plte[v]; out[o + 1] = plte[v + 1]; out[o + 2] = plte[v + 2];
        } else if (color === 0 || color === 4) {
          out[o] = out[o + 1] = out[o + 2] = raw[px];
        } else {
          out[o] = raw[px]; out[o + 1] = raw[px + step]; out[o + 2] = raw[px + 2 * step];
        }
      } else {                                    // 1/2/4 bit: palette or gray
        var bit = x * depth;
        var byte = raw[r + (bit >> 3)];
        v = (byte >> (8 - depth - (bit & 7))) & maxv;
        if (color === 3) {
          v *= 3;
          out[o] = plte[v]; out[o + 1] = plte[v + 1]; out[o + 2] = plte[v + 2];
        } else {
          v = Math.round(v * 255 / maxv);
          out[o] = out[o + 1] = out[o + 2] = v;
        }
      }
    }
  }
  return out;
}

module.exports = { decode: decodePng };
