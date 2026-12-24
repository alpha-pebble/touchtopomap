// What strangers will run into: no GPS yet, no network, a phone app that restarts, a
// first hello that got lost. The real index.js on a fake clock.  node test/test_field.js
var fs = require('fs'), path = require('path');
var PNG = fs.readFileSync(path.join(__dirname, 'fixtures', 'topo_14_3088_6430.png'));
var pass = 0, fail = 0;
function ok(name, cond, note) {
  if (cond) pass++; else fail++;
  console.log((cond ? '  ok   ' : '  FAIL ') + name + (note !== undefined ? '   ' + note : ''));
}

// ---- a clock that only moves when told to ----
var now = 1e12, q = [], ids = 0;
Date.now = function () { return now; };
global.setTimeout = function (f, ms) { q.push({ id: ++ids, at: now + (ms || 0), f: f }); return ids; };
global.setInterval = function (f, ms) { q.push({ id: ++ids, at: now + ms, f: f, every: ms }); return ids; };
global.clearTimeout = global.clearInterval = function (id) { q = q.filter(function (t) { return t.id !== id; }); };
function run(ms) {
  var end = now + ms;
  for (;;) {
    q.sort(function (a, b) { return a.at - b.at || a.id - b.id; });
    if (!q.length || q[0].at > end) break;
    var t = q.shift(); now = t.at;
    if (t.every) { t.at += t.every; q.push(t); }
    t.f();
  }
  now = end;
}

var net = 'ok', refuse = 0, sent, handlers, fixCb, watches, requests = 0, agents = {};
global.XMLHttpRequest = function () {
  var x = this;
  x.open = function () { };
  x.setRequestHeader = function (k, v) { agents[k] = v; };
  x.send = function () {
    requests++;
    setTimeout(function () {
      if (net === 'down') { x.status = 0; x.onerror(); return; }
      var b = net === 'html' ? Buffer.from('<html>busy</html>') : PNG;
      x.status = 200; x.response = b.buffer.slice(b.byteOffset, b.byteOffset + b.length); x.onload();
    }, 50);
  };
};
global.Pebble = {
  addEventListener: function (ev, f) { handlers[ev] = f; },
  sendAppMessage: function (m, y, n) {
    if (refuse > 0) { refuse--; if (n) setTimeout(n, 5); return; }
    sent.push(m); if (y) setTimeout(y, 5);
  }
};
Object.defineProperty(global, 'navigator', { configurable: true, value: { geolocation: {
  watchPosition: function (f) { fixCb = f; watches++; return watches; },
  clearWatch: function () { }, getCurrentPosition: function () { } } } });
console.log = (function (l) { return function (s) { if (!/^(map|TouchTopoMap)/.test(s)) l(s); }; })(console.log);

function boot() {                       // a fresh phone side, as after an app restart
  q = []; sent = []; handlers = {}; watches = 0; net = 'ok'; refuse = 0;
  ['index', 'tiles', 'quant', 'png', 'inflate'].forEach(function (f) {
    delete require.cache[require.resolve('../src/pkjs/' + f)]; });
  require('../src/pkjs/index.js');
  handlers.ready();
}
function say(p) { handlers.appmessage({ payload: p }); }
function hello(seq) { say({ CMD: 1, W_INBOX: 8192, V_ZOOM: 15, V_SEQ: seq || 0 }); }
var LAT = 36.06, LON = -112.14;
function fix(la, lo, acc) { fixCb({ coords: { latitude: la, longitude: lo, accuracy: acc || 10 } }); }
function warmUp() { fix(LAT, LON); run(3100); fix(LAT, LON); }
function frames() { return sent.filter(function (m) { return m.F_META; }); }
function sharp() { return frames().filter(function (m) { return !m.F_META[7]; }); }
function statuses() { return sent.filter(function (m) { return m.STATUS !== undefined; }).map(function (m) { return m.STATUS; }); }
function last(a) { return a[a.length - 1]; }

console.log('\n--- the first hello can be lost ---');
boot(); run(4100);
ok('the phone keeps asking until the watch speaks', statuses().filter(function (s) { return s === 5; }).length === 3);
hello(); sent = []; run(20000);
ok('and stops once it has', statuses().indexOf(5) === -1);

console.log('\n--- no position yet ---');
boot(); hello(); run(100);
ok('the watch is told we are locating', last(statuses()) === 2);
say({ CMD: 2, V_DX: 0, V_DY: 0, V_ZOOM: 16, V_SEQ: 1 }); run(3000);
ok('zooming does not draw 0,0', frames().length === 0);
run(26000);
ok('after 25 s it says there is no location', last(statuses()) === 6, statuses().join(','));
warmUp(); run(2000);
ok('the first fix draws the view that was asked for', sharp().length === 1 && sharp()[0].F_SEQ === 1);
ok('at the zoom that was asked for', Math.abs(sharp()[0].MPP_CM - 193) < 3, sharp()[0].MPP_CM + ' cm/px');
ok('and the status clears', last(statuses()) === 0);
ok('tile requests say who is asking', /^TouchTopoMap\//.test(agents['User-Agent'] || ''), agents['User-Agent']);

console.log('\n--- indoors, Wi-Fi accuracy only ---');
boot(); hello(); run(1000); fix(LAT, LON, 80); run(3100); fix(LAT, LON, 80); run(1000);
ok('80 m is refused at first', frames().length === 0);
run(7000); fix(LAT, LON, 80); run(3100); fix(LAT, LON, 80); run(2000);
ok('and accepted after ten seconds', sharp().length === 1);

console.log('\n--- no network ---');
boot(); hello(); net = 'down'; warmUp(); run(2000);
ok('no grey rectangle is sent', frames().length === 0);
ok('the watch is told there is no internet', last(statuses()) === 3, statuses().join(','));
net = 'ok'; run(5000);
ok('the map comes back by itself', sharp().length === 1 && last(statuses()) === 0);
net = 'html'; say({ CMD: 2, V_DX: 0, V_DY: 0, V_ZOOM: 12, V_SEQ: 1 }); run(1000);
ok('a server that answers with a web page is a different message', last(statuses()) === 4);
var before = requests; run(3600 * 1000);
ok('retries are bounded', requests - before < 80, (requests - before) + ' requests in an hour');
net = 'ok'; say({ CMD: 2, V_DX: 0, V_DY: 0, V_ZOOM: 14, V_SEQ: 2 }); run(3000);
ok('one bad spell does not leave the light red', last(statuses()) === 0);

console.log('\n--- standing still costs nothing ---');
boot(); hello(); warmUp(); run(3000); sent = []; before = requests;
for (var i = 0; i < 300; i++) { fix(LAT + (i % 2) * 1e-6, LON); run(1000); }
ok('five minutes of fixes on the spot', sent.length === 0 && requests === before,
   sent.length + ' messages, ' + (requests - before) + ' tiles');
for (i = 1; i <= 60; i++) { fix(LAT, LON + i * 1.5e-5); run(1000); }
ok('a minute of walking still moves the dot', sent.length >= 8 && sent.length <= 40, sent.length + ' messages');
ok('...to the right place', ((last(sent).MARK >> 16) & 0x7ff) - 1024 === Math.round(60 * 1.5e-5 / 360 * 256 * 32768) ||
   Math.abs(((last(sent).MARK >> 16) & 0x7ff) - 1024 - 21) <= 2, ((last(sent).MARK >> 16) & 0x7ff) - 1024 + ' px');

console.log('\n--- the location service dies ---');
var w0 = watches; run(130000);
ok('it is registered again', watches > w0);
sent = []; run(70000);
ok('and the dot is reported old', sent.some(function (m) { return ((m.MARK_Q >> 16) & 0x7fff) >= 180; }));

console.log('\n--- the phone app restarts under a running watch ---');
boot(); run(10); hello(77); warmUp(); run(2000);
ok('the new map answers the request the watch is on', sharp().length === 1 && sharp()[0].F_SEQ === 77);

console.log('\n--- a busy watch refuses the frame header twice ---');
boot(); hello(); fix(LAT, LON); run(3100); refuse = 2; fix(LAT, LON); run(3000);
ok('the frame still arrives', sharp().length === 1);

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail ? 1 : 0);
