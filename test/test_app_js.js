// Drives the real src/pkjs/index.js with Pebble, XHR and geolocation stubbed:
// the protocol, the GPS warm-up gate and the chunking, checked without a watch.
//   node test/test_app_js.js
var fs = require('fs'), path = require('path');
var FIX = path.join(__dirname, 'fixtures');

var sent = [], handlers = {}, fixCb = null;
var pass = 0, fail = 0;
function ok(name, cond, note) {
  if (cond) { pass++; console.log('  ok   ' + name + (note ? '   ' + note : '')); }
  else { fail++; console.log('  FAIL ' + name + (note ? '   ' + note : '')); }
}

global.Pebble = {
  addEventListener: function (ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
  sendAppMessage: function (msg, okCb, failCb) { sent.push(msg); if (okCb) setTimeout(okCb, 0); }
};
global.XMLHttpRequest = function () {
  this.open = function (m, url) { this._url = url; };
  this.send = function () {
    var self = this;
    var f = 'topo_14_3088_6430.png';
    var buf = fs.readFileSync(path.join(FIX, f));
    setTimeout(function () {
      self.status = 200;
      self.response = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      if (self.onload) self.onload();
    }, 0);
  };
};
// Node has had its own read-only `navigator` global since v21, so this has to be
// defined over it rather than assigned.
Object.defineProperty(global, 'navigator', {
  configurable: true,
  value: {
    geolocation: {
      watchPosition: function (cb) { fixCb = cb; return 1; },
      getCurrentPosition: function (cb) { }
    }
  }
});

require('../src/pkjs/index.js');
function fire(payload) { (handlers.appmessage || []).forEach(function (fn) { fn({ payload: payload }); }); }
function ready() { (handlers.ready || []).forEach(function (fn) { fn(); }); }
function fixAt(lat, lon, acc) { fixCb({ coords: { latitude: lat, longitude: lon, accuracy: acc } }); }
function metas() { return sent.filter(function (m) { return m.F_META; }); }
function chunks() { return sent.filter(function (m) { return m.F_DATA; }); }

var LAT = 36.06, LON = -112.14;

ready();

console.log('\n--- hello sizes the chunks ---');
sent.length = 0;
fire({ CMD: 1, W_INBOX: 8192 });

console.log('\n--- the gps warm-up gate ---');
// The first fix out of this bridge is a cached last-known location. One fix must
// never move the map; learned 21 km from a trailhead.
fixAt(LAT, LON, 20);
ok('a single fix does not centre the map', metas().length === 0 && !sent.some(function (m) { return m.MARK; }));
// Same place, but too soon: still not trusted.
fixAt(LAT, LON, 20);
ok('a second fix within 3 s is still not enough', metas().length === 0);

setTimeout(function () {
  fixAt(LAT, LON, 20);

  setTimeout(function () {
    console.log('\n--- the first frame ---');
    ok('a consistent fix 3 s later warms up and renders', metas().length === 2,
       metas().length + ' frames (sharp + underlay)');
    var m = metas()[0];
    ok('frame is 200x228', m.F_META[0] + (m.F_META[1] << 8) === 200 &&
                           m.F_META[2] + (m.F_META[3] << 8) === 228);
    ok('4 bits per pixel, full scale, map layer',
       m.F_META[4] === 4 && m.F_META[5] === 1 && m.F_META[6] === 0);
    ok('palette travels with the first frame', !!m.PALETTE && m.PALETTE.length === 16);
    // The default zoom is 15, where a pixel is about 3.9 m at this latitude.
    ok('scale bar gets centimetres per pixel', m.MPP_CM > 350 && m.MPP_CM < 420, m.MPP_CM + ' cm');
    ok('view token is set', typeof m.F_TOKEN === 'number' && m.F_TOKEN > 0);
    // Grand Canyon: about 10 degrees east. Without this the north arrow would be
    // pointing 10 degrees off the north the map is drawn with, which is wider than
    // the window it calls "aligned".
    ok('the frame carries the local declination', m.DECL >= 9 && m.DECL <= 11,
       m.DECL + ' degrees east');
    ok('the dot is at the centre of the first frame',
       ((m.MARK >> 16) & 0x7ff) - 1024 === 0 && (m.MARK & 0x7ff) - 1024 === 0);

    // The underlay follows the sharp frame: same bytes, four times the ground.
    var um = metas()[1];
    ok('the underlay is 164x178 at half resolution',
       um.F_META[0] + (um.F_META[1] << 8) === 164 && um.F_META[2] + (um.F_META[3] << 8) === 178 &&
       um.F_META[5] === 2);
    ok('and is flagged as an underlay', um.F_META[7] === 1 && m.F_META[7] === 0);

    // Chunks arrive sharp-frame-first, so split them at the second offset 0.
    var cs = chunks();
    var sharpBytes = 0, underBytes = 0, seen = 0, split = cs.length;
    for (var ci = 0; ci < cs.length; ci++) {
      if (cs[ci].F_OFF === 0 && ++seen === 2) { split = ci; break; }
    }
    cs.slice(0, split).forEach(function (c) { sharpBytes += c.F_DATA.length; });
    cs.slice(split).forEach(function (c) { underBytes += c.F_DATA.length; });
    ok('the whole sharp frame arrives', sharpBytes === 100 * 228, sharpBytes + ' B');
    ok('the underlay costs no more than a screen', underBytes === 82 * 178 && underBytes < sharpBytes,
       underBytes + ' B for 4x the ground');
    ok('chunked at the size hello asked for', cs[0].F_DATA.length === 8000,
       cs.map(function (c) { return c.F_DATA.length; }).join('+'));
    var offsets = cs.slice(0, split).map(function (c) { return c.F_OFF; });
    ok('offsets are contiguous and ascending', offsets.join(',') === '0,8000,16000', offsets.join(','));
    ok('every chunk carries the same sequence number',
       cs.every(function (c) { return c.F_SEQ === m.F_SEQ; }));

    console.log('\n--- panning moves the centre ---');
    var tok0 = m.F_TOKEN;                  // the frame the watch is showing
    sent.length = 0;
    fire({ CMD: 2, V_DX: 100, V_DY: 0, V_ZOOM: 15, V_LAYER: 0, V_SEQ: 7, V_QUICK: 0,
           F_TOKEN: tok0 });
    setTimeout(function () {
      var pm = metas()[0];
      ok('the pan answers the sequence number it was asked with', pm && pm.F_SEQ === 7);
      // The dot stays on the ground, so it must move the other way on screen.
      var mx = ((pm.MARK >> 16) & 0x7ff) - 1024;
      ok('the gps dot moves opposite to the pan', mx === -100, 'dot at ' + mx);

      // A drag sends several requests, every one measured from the frame still on
      // screen. If the phone applies each to wherever it last wandered, 100 then
      // 200 becomes 300: the underlay drifts away from the sharp frame and the
      // picture jumps when the finger lifts. It did exactly that in the field.
      console.log('\n--- two pans from the same frame must not compound ---');
      sent.length = 0;
      fire({ CMD: 2, V_DX: 200, V_DY: 0, V_ZOOM: 15, V_LAYER: 0, V_SEQ: 71, V_QUICK: 1,
             F_TOKEN: tok0 });
      setTimeout(function () {
      var cm = metas()[0];
      var cmx = ((cm.MARK >> 16) & 0x7ff) - 1024;
      ok('the second pan is measured from the same frame, not from the first result',
         cmx === -200, 'dot at ' + cmx + ' (compounding would give -300)');
      ok('a drag now gets a full-resolution frame',
         cm.F_META[0] + (cm.F_META[1] << 8) === 200 && cm.F_META[5] === 1 &&
         cm.F_META[7] === 0,
         cm.F_META[0] + 'x' + cm.F_META[2] + ' scale ' + cm.F_META[5]);

      // The next request also drops a zoom level, which must halve the world:
      // a pan is expressed in the pixels of the frame the watch is showing, so
      // the phone applies it at the old zoom and only then changes zoom.
      console.log('\n--- one zoom out, and the underlay that follows a settle ---');
      sent.length = 0;
      fire({ CMD: 2, V_DX: 0, V_DY: 0, V_ZOOM: 14, V_LAYER: 0, V_SEQ: 8, V_QUICK: 0 });
      setTimeout(function () {
        var qm = metas()[0];
        ok('a settled view gets a sharp frame and then an underlay',
           metas().length === 2 && qm.F_META[7] === 0 && metas()[1].F_META[7] === 1,
           metas().length + ' frame(s)');
        var um2 = metas()[1];
        ok('the underlay is the 164x178 half-resolution one',
           um2.F_META[0] === 164 && um2.F_META[2] === 178 && um2.F_META[5] === 2);
        ok('one zoom out doubles metres per pixel',
           Math.abs(qm.MPP_CM - 2 * pm.MPP_CM) <= 2, pm.MPP_CM + ' -> ' + qm.MPP_CM);
        // The dot sat 200 px out at z15, so it must sit 100 px out at z14.
        ok('...and halves the dot offset', ((qm.MARK >> 16) & 0x7ff) - 1024 === -100,
           'dot at ' + (((qm.MARK >> 16) & 0x7ff) - 1024));
        var qtotal = chunks().filter(function (c) { return c.F_SEQ === 8; })
                             .reduce(function (a, c) { return a + c.F_DATA.length; }, 0);
        ok('a settle costs one sharp frame plus one underlay',
           qtotal === 100 * 228 + 82 * 178, qtotal + ' B');

        console.log('\n--- there is only one layer now ---');
        sent.length = 0;
        fire({ CMD: 2, V_DX: 0, V_DY: 0, V_ZOOM: 14, V_LAYER: 1, V_SEQ: 9, V_QUICK: 0 });
        setTimeout(function () {
          var sm = metas()[0];
          ok('a request for a layer that no longer exists is clamped to the map',
             sm && sm.F_META[6] === 0, 'layer ' + (sm && sm.F_META[6]));
          ok('and it still answers with a frame', !!sm);
          // Count only this request's chunks: a chunk from the abandoned previous
          // frame can still land after the switch, which is correct behaviour.
          var mine = chunks().filter(function (c) { return c.F_SEQ === 9; })
                             .reduce(function (a, c) { return a + c.F_DATA.length; }, 0);
          ok('satellite sends a sharp frame and an underlay',
             metas().length === 2 && mine === 100 * 228 + 82 * 178,
             metas().length + ' frames, ' + mine + ' B');

          console.log('\n--- a superseded request is abandoned ---');
          sent.length = 0;
          fire({ CMD: 2, V_DX: 10, V_DY: 0, V_ZOOM: 14, V_LAYER: 1, V_SEQ: 10, V_QUICK: 0 });
          fire({ CMD: 2, V_DX: 10, V_DY: 0, V_ZOOM: 14, V_LAYER: 1, V_SEQ: 11, V_QUICK: 0 });
          setTimeout(function () {
            var seqs = {};
            chunks().forEach(function (c) { seqs[c.F_SEQ] = (seqs[c.F_SEQ] || 0) + 1; });
            ok('only the newest sequence sends a full frame',
               !seqs[10] || seqs[10] < 3, JSON.stringify(seqs));

            console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
            process.exit(fail ? 1 : 0);
          }, 300);
        }, 300);
      }, 300);
      }, 300);
    }, 300);
  }, 200);
}, 3100);
