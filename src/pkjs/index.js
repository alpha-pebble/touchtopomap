// ============================================================================
// TouchTopoMap — phone side. Owns the map: where the view is, which tiles that needs,
// what colour every pixel ends up, and where the GPS dot falls on the screen.
// The watch receives a rectangle of palette indices and a handful of integers.
//
// Protocol
//   watch -> CMD 1 hello (W_INBOX V_ZOOM V_SEQ) · 2 view (V_DX V_DY V_ZOOM V_LAYER V_SEQ
//                                            V_QUICK) · 3 recentre
//   phone -> F_SEQ F_META F_TOKEN MPP_CM [PALETTE] [MARK MARK_Q] STATUS
//            then F_OFF + F_DATA chunks until the frame is complete
//   STATUS 5 is the phone asking for a hello: this code has just (re)started and
//   does not know the inbox size, the zoom or the sequence number yet.
// ============================================================================

var JS_VERSION = '1.5.2';

var tiles = require('./tiles');
var quant = require('./quant');

var W = 200, H = 228;                  // emery screen
var OVER_MARGIN = 64;                  // how far past the screen the underlay reaches
var OVER_W = (W + 2 * OVER_MARGIN) / 2;   // 164, half resolution
var OVER_H = (H + 2 * OVER_MARGIN) / 2;   // 178
var BPP = 4;
var MAX_CHUNK = 8000;                  // measured: bigger chunks win, this is the cap
var TILE_DEADLINE_MS = 1200;           // draw with what we have, refine when the rest lands

// ---- view state: the phone is the only thing that knows where we are --------
var curLat = 0, curLon = 0, curZ = 15, curLayer = 0;
var haveCenter = false;                // false until GPS or the first pan
var lastPaletteLayer = -1;

// ---- link ------------------------------------------------------------------
var chunkSize = 1000;
var curSeq = -1;                       // the only frame anybody still wants
var busy = false, queued = null;
var greeted = false, pings = 0;        // has the watch said anything since we started
var shown = null;                      // the last sharp frame the watch fully received
var askedAt = 0;                       // when the current view was requested
var lastPos = null;                    // the last dot sent, so repeats stay off the air

// ---- gps -------------------------------------------------------------------
var watchId = null, pollTimer = null;
var gpsLat = null, gpsLon = null, gpsAcc = 0, gpsAt = 0, warm = false;
var wLat = null, wLon = null, wAt = 0;  // warm-up pairing anchor
var WARM_ACC = 60, WARM_MS = 3000, WARM_DIST = 300;
// Indoors the phone locates by Wi-Fi and never gets under 60 m. After ten seconds a
// rough position beats an empty screen; the accuracy circle says how rough.
var WARM_RELAX_MS = 10000, WARM_ACC_ROUGH = 1000;
var NOLOC_MS = 25000;                  // silent this long: tell the user, not just wait
var GPS_DEAD_MS = 120000;              // iOS watchPosition can die for good; re-register
var GPS_STALE_MS = 180000;             // ...and past this the dot is honestly old
var gpsStartAt = 0, recycledAt = 0, staleSent = false;

function zoomFor(z, layer) {
  var L = tiles.LAYERS[layer];
  return clamp((z | 0) || curZ, L.minZ, L.maxZ);
}
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function metres(la1, lo1, la2, lo2) {
  var R = 6371000, rad = Math.PI / 180;
  var dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
  var a = Math.sin(dLa / 2) * Math.sin(dLa / 2) +
          Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ---------------------------------------------------------------- status ----
var ST_OK = 0, ST_WARMING = 1, ST_NOFIX = 2, ST_NONET = 3, ST_TILE = 4;
var ST_HELLO = 5, ST_NOLOC = 6;
var tileState = ST_OK;                 // of the view on screen, recomputed every round
var lastStatus = -1;
function status() {
  if (!warm) {
    if (wLat !== null) return ST_WARMING;
    return Date.now() - gpsStartAt > NOLOC_MS ? ST_NOLOC : ST_NOFIX;
  }
  return tileState;
}
// Only on a change, and never into the middle of a frame - frames carry it anyway.
function pushStatus() {
  var st = status();
  if (busy || st === lastStatus) return;
  lastStatus = st;
  Pebble.sendAppMessage({ STATUS: st });
}

// A view is identified by where it is and how far in. The token travels both ways:
// the watch compares tokens to decide whether the frame it cached for the other
// layer is still the truth, and it sends back the token of the frame its pan is
// measured against.
function token(cx, cy) {
  return ((curZ * 2654435761) ^ (Math.round(cx) * 40503) ^ Math.round(cy)) & 0x3fffffff;
}

// Where each sharp frame was centred. A pan arrives as "so many pixels from the
// frame I am showing", and the phone must apply it to THAT frame's centre, not to
// wherever it has since wandered. Applying it to a rolling centre made every
// mid-drag request compound the last one: the underlay drifted away from the sharp
// frame, and the picture jumped when the finger came up.
var anchors = {}, anchorOrder = [];
function rememberAnchor(tok, lat, lon, z) {
  if (!anchors[tok]) anchorOrder.push(tok);
  anchors[tok] = { lat: lat, lon: lon, z: z };
  while (anchorOrder.length > 8) delete anchors[anchorOrder.shift()];
}

// ----------------------------------------------------------------- frame ----
// Two shapes of frame:
//   sharp     200x228 at full resolution - exactly the screen
//   underlay  164x178 at half resolution - the screen plus 64 px of margin all
//             round, for the same bytes. The watch draws it beneath the sharp
//             frame, so a drag reveals real map instead of grey.
// While the finger is down the frame is still full resolution - the link turned out
// fast enough that dropping detail bought nothing worth the seam it created. The
// underlay is only refreshed once the view settles; the one from the previous settle
// keeps covering the margins meanwhile, and the watch keeps its offset correct.
var retryTimer = null, RETRY_S = [4, 12, 30, 60, 60, 60];
function render(seq, quick, attempt) {
  curSeq = seq;
  askedAt = Date.now();
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  retryLater(seq, attempt || 0);
  if (quick) { compose(seq, false, null); return; }
  compose(seq, false, function () { compose(seq, true, null); });
}

// Out of coverage the tiles fail and nothing would ask again until the next touch.
// A few spaced retries bring the map back by themselves; then it waits for the user.
function retryLater(seq, attempt) {
  retryPlan = function () {
    if (seq !== curSeq || attempt >= RETRY_S.length || retryTimer) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (seq === curSeq) render(seq, false, attempt + 1);
    }, RETRY_S[attempt] * 1000);
  };
}
var retryPlan = null;

function compose(seq, under, then) {
  var w = under ? OVER_W : W, h = under ? OVER_H : H, step = under ? 2 : 1;
  var cx = tiles.lonToWorldX(curLon, curZ), cy = tiles.latToWorldY(curLat, curZ);
  var pal = quant.palette(BPP);
  var need = tiles.neededTiles(cx, cy, w, h, step, curZ);

  tiles.ensureTiles(curLayer, curZ, need, function (complete) {
    if (seq !== curSeq) return;                    // the finger has moved on
    var gone = tiles.missing(curLayer, curZ, need);
    if (complete && !under) {
      tileState = !gone ? ST_OK
                : (gone === need.length && tiles.stats.lastFail === 'net') ? ST_NONET : ST_TILE;
      if (gone && retryPlan) retryPlan();
    }
    // Nothing at all to draw: keep whatever the watch has rather than replace it with
    // a grey rectangle, and let the status say why.
    if (gone === need.length) { if (complete) pushStatus(); return; }
    var idx = tiles.composeIndices(curLayer, curZ, cx, cy, w, h, step, pal);
    sendFrame(seq, w, h, step, quant.pack(idx, w, h, BPP), pal, cx, cy, under,
              complete ? then : null);             // chain only off the final pass
    if (complete && !under) prefetch(cx, cy, w, h);
  }, TILE_DEADLINE_MS);
}

// One frame at a time on the wire. A second one asked for while the first is still
// going replaces whatever was queued rather than fighting it for the outbox.
function sendFrame(seq, w, h, scale, bytes, pal, cx, cy, under, then) {
  var job = function () { startFrame(seq, w, h, scale, bytes, pal, cx, cy, under, then); };
  if (busy) { queued = job; return; }
  job();
}

function startFrame(seq, w, h, scale, bytes, pal, cx, cy, under, then) {
  var tok = token(cx, cy);
  var anchor = under ? null : { tok: tok, lat: curLat, lon: curLon, z: curZ, seq: seq };
  var first = {
    F_SEQ: seq,
    F_META: [w & 255, w >> 8, h & 255, h >> 8, BPP, scale, curLayer, under ? 1 : 0],
    F_TOKEN: tok,
    MPP_CM: tiles.mppCm(curLat, curZ),
    STATUS: status()
  };
  // Degrees east of true north here. The watch draws the map true-north-up, so it
  // needs this to point its arrow at the north the map actually uses.
  var dec = tiles.declination(curLat, curLon);
  if (dec !== null) first.DECL = Math.round(dec);
  if (curLayer !== lastPaletteLayer) { first.PALETTE = pal.colors; lastPaletteLayer = curLayer; }
  addMarker(first, cx, cy, curZ);
  lastStatus = first.STATUS;

  busy = true;
  sendMeta(seq, first, bytes, 0, under, then, anchor);
}

// The header gets the same three retries as a chunk: losing it loses the frame.
function sendMeta(seq, first, bytes, retries, under, then, anchor) {
  if (seq !== curSeq) { finishFrame(); return; }
  Pebble.sendAppMessage(first,
    function () { sendChunk(seq, bytes, 0, 0, under, then, anchor); },
    function () {
      if (retries >= 3) { finishFrame(); console.log('map: frame header refused, ' + seq); return; }
      setTimeout(function () {
        sendMeta(seq, first, bytes, retries + 1, under, then, anchor);
      }, 150);
    });
}

function finishFrame() {
  busy = false;
  var q = queued;
  queued = null;
  if (q) q();
}

function sendChunk(seq, bytes, off, retries, under, then, anchor) {
  if (seq !== curSeq) { finishFrame(); return; }    // superseded mid-transfer
  if (off >= bytes.length) {
    console.log('map: ' + (under ? 'underlay ' : 'frame ') + seq + ' done, ' +
                bytes.length + ' B');
    // The watch has it now (this ack came after it processed the last chunk), so
    // this is the frame its next pan will be measured against.
    if (anchor) { rememberAnchor(anchor.tok, anchor.lat, anchor.lon, anchor.z); shown = anchor; }
    finishFrame();
    if (then) then();
    return;
  }
  var n = Math.min(chunkSize, bytes.length - off);
  var arr = [];
  for (var i = 0; i < n; i++) arr.push(bytes[off + i]);
  Pebble.sendAppMessage({ F_SEQ: seq, F_OFF: off, F_DATA: arr },
    function () { sendChunk(seq, bytes, off + n, 0, under, then, anchor); },
    function () {
      if (retries >= 3) { finishFrame(); console.log('map: gave up at ' + off); return; }
      setTimeout(function () {
        sendChunk(seq, bytes, off, retries + 1, under, then, anchor);
      }, 150);
    });
}

// Where the GPS dot falls, in screen pixels from the frame centre. The watch
// draws a dot; it has no idea what a latitude is.
function addMarker(msg, cx, cy, z) {
  if (gpsLat === null) return;
  var mx = Math.round(tiles.lonToWorldX(gpsLon, z) - cx);
  var my = Math.round(tiles.latToWorldY(gpsLat, z) - cy);
  mx = clamp(mx, -1023, 1023); my = clamp(my, -1023, 1023);
  msg.MARK = ((mx + 1024) << 16) | (my + 1024);
  var age = Math.round((Date.now() - gpsAt) / 1000);
  msg.MARK_Q = clamp(Math.round(gpsAcc), 0, 2000) |
               (clamp(age, 0, 32000) << 16) | (warm ? 0 : 0x8000);
  lastPos = { x: mx, y: my, acc: gpsAcc, t: Date.now() };
}

// One screen's worth of neighbours, so the next pan is already in memory. The
// network is twelve times the cost of decoding, so this is where the time goes.
function prefetch(cx, cy, w, h) {
  var ring = tiles.neededTiles(cx, cy, w * 2, h * 2, 1, curZ);
  tiles.ensureTiles(curLayer, curZ, ring, function () { });
}

// ------------------------------------------------------------------- gps ----
function onFix(p) {
  var la = p.coords.latitude, lo = p.coords.longitude;
  var ac = p.coords.accuracy === undefined ? 50 : p.coords.accuracy;
  var now = Date.now();

  if (!warm) {
    // The first fix after watchPosition is a cached last-known location - the
    // bridge ignores maximumAge and has no pos.timestamp to check. Centring the
    // map on it once put another app of mine 21 km from the trailhead. So: two fixes,
    // at least 3 s apart, close enough to each other to be the same place.
    if (ac > (now - gpsStartAt < WARM_RELAX_MS ? WARM_ACC : WARM_ACC_ROUGH)) return;
    if (wLat === null) { wLat = la; wLon = lo; wAt = now; return; }
    if (now - wAt < WARM_MS) return;
    if (metres(wLat, wLon, la, lo) > Math.max(WARM_DIST, ac)) { wLat = la; wLon = lo; wAt = now; return; }
    warm = true;
    console.log('map: gps warm after ' + Math.round((now - wAt) / 1000) + ' s');
  }

  gpsLat = la; gpsLon = lo; gpsAcc = ac; gpsAt = now; staleSent = false;

  if (!haveCenter) {                 // first trustworthy fix centres the map
    curLat = la; curLon = lo; haveCenter = true;
    render(curSeq < 0 ? 0 : curSeq, false);
  } else {
    sendPosition(false);
  }
}

// The dot, measured from the frame the watch is showing. The phone reports a fix
// every second or so and most of them move the dot by nothing, so a message goes out
// only when there is something to see: two pixels, a new status, a changed accuracy.
function sendPosition(force) {
  if (busy || gpsLat === null || !shown) return;
  // A new view is on its way and will carry the dot itself.
  if (shown.seq !== curSeq && Date.now() - askedAt < 5000) return;
  var prev = lastPos, st = status(), msg = { STATUS: st };
  addMarker(msg, tiles.lonToWorldX(shown.lon, shown.z), tiles.latToWorldY(shown.lat, shown.z), shown.z);
  if (!force && prev && st === lastStatus && Math.abs(lastPos.x - prev.x) < 2 &&
      Math.abs(lastPos.y - prev.y) < 2 && Math.abs(gpsAcc - prev.acc) < 15) {
    lastPos = prev;                    // measure drift from what the watch has
    return;
  }
  lastStatus = st;
  Pebble.sendAppMessage(msg);
}

function watchGps() {
  watchId = navigator.geolocation.watchPosition(onFix, function (e) {
    console.log('map: gps error ' + (e && e.message));
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

function startGps() {
  if (watchId !== null) return;
  gpsStartAt = Date.now();
  watchGps();
  pollTimer = setInterval(gpsTick, 3000);
}

function gpsTick() {
  var now = Date.now();
  if (!warm) {
    // iOS only reports on change, so a standing user never warms up without asking.
    navigator.geolocation.getCurrentPosition(onFix, function () { },
                                             { enableHighAccuracy: true });
    pushStatus();                      // "finding you" becomes "no location" by itself
    return;
  }
  // After a long loss of signal watchPosition can stay silent for good; only a fresh
  // registration wakes it. Learned in the field.
  if (now - gpsAt > GPS_DEAD_MS && now - recycledAt > GPS_DEAD_MS) {
    recycledAt = now;
    if (navigator.geolocation.clearWatch) navigator.geolocation.clearWatch(watchId);
    watchGps();
  }
  if (now - gpsAt > GPS_STALE_MS && !staleSent) { staleSent = true; sendPosition(true); }
}

// The watch opens its app before this code is running, so its first hello can be lost.
// Ask for it until the watch answers.
function ping() {
  if (greeted || pings++ >= 10) return;
  Pebble.sendAppMessage({ STATUS: ST_HELLO });
  setTimeout(ping, 2000);
}

// ---------------------------------------------------------------- events ----
Pebble.addEventListener('ready', function () {
  console.log('TouchTopoMap JS ' + JS_VERSION + ' ready');
  startGps();
  ping();
});

Pebble.addEventListener('appmessage', function (e) {
  var p = e.payload, cmd = p.CMD;
  greeted = true;

  if (cmd === 1) {                                   // hello: size the chunks
    var inbox = p.W_INBOX || 2044;
    chunkSize = Math.max(128, Math.min(inbox - 96, MAX_CHUNK));
    console.log('map: watch inbox ' + inbox + ', chunk ' + chunkSize);
    startGps();
    curZ = zoomFor(p.V_ZOOM, 0);
    curSeq = p.V_SEQ | 0;
    if (haveCenter) render(curSeq, false);
    else { lastStatus = -1; pushStatus(); }
    return;
  }

  if (cmd === 2) {                                   // view: pan / zoom / layer
    var dx = p.V_DX | 0, dy = p.V_DY | 0;
    var layer = clamp(p.V_LAYER | 0, 0, tiles.LAYERS.length - 1);
    if ((dx || dy) && (haveCenter || anchors[p.F_TOKEN | 0])) {
      // The pan is measured in the pixels of the frame the watch is SHOWING, at
      // that frame's zoom - so it is applied to that frame's centre. Anything else
      // compounds: two mid-drag requests of 60 and 120 px would move the map 180.
      var base = anchors[p.F_TOKEN | 0];
      var bLat = base ? base.lat : curLat;
      var bLon = base ? base.lon : curLon;
      var bZ = base ? base.z : curZ;
      curLon = tiles.worldXToLon(tiles.lonToWorldX(bLon, bZ) + dx, bZ);
      curLat = tiles.worldYToLat(tiles.latToWorldY(bLat, bZ) + dy, bZ);
      haveCenter = true;
    }
    curLayer = layer;
    curZ = zoomFor(p.V_ZOOM, layer);
    if (!haveCenter && gpsLat !== null) { curLat = gpsLat; curLon = gpsLon; haveCenter = true; }
    // No position yet means no map: remember what was asked and let the first fix draw
    // it. Rendering anyway showed 0,0 - open water off West Africa.
    if (!haveCenter) { curSeq = p.V_SEQ | 0; pushStatus(); return; }
    render(p.V_SEQ | 0, p.V_QUICK === 1);
    return;
  }

  if (cmd === 3) {                                   // recentre on the dot
    if (gpsLat === null) { Pebble.sendAppMessage({ STATUS: status() }); return; }
    curLat = gpsLat; curLon = gpsLon; haveCenter = true;
    curZ = zoomFor(p.V_ZOOM, curLayer);
    render(p.V_SEQ | 0, false);
    return;
  }
});
