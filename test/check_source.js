// Static checks that stand in for a compiler. The C can only be built in CloudPebble,
// so a mistake gcc would catch instantly otherwise costs a whole paste-build-read cycle.
// These classes have all actually bitten, plus one that is specific to this project: the palette
// lives in two languages and must not drift.
//   • a static function called above its definition with no prototype — a hard -Werror
//   • unbalanced braces after a scripted patch
//   • printf-style argument counts (this file is full of multi-line snprintf)
//   • a MESSAGE_KEY_* the phone never mentions, or vice versa — silent at build time
//   • main.c PAL16/PAL4 vs the palettes in quant.js
// Run: node test/check_source.js
var fs = require('fs'), path = require('path'), vm = require('vm');

var root = path.join(__dirname, '..');
function read(f) { return fs.readFileSync(path.join(root, f), 'utf8'); }
var BSLASH = String.fromCharCode(92);

var rows = [];
function check(label, ok, extra) {
  rows.push(!!ok);
  console.log((ok ? '  PASS ' : '  FAIL ') + label +
              (extra !== undefined && extra !== null && extra !== '' ? '  [' + extra + ']' : ''));
}

// Blank out comments and string literals, keeping every newline so line numbers hold.
function strip(src) {
  var out = '', i = 0, n = src.length;
  while (i < n) {
    var c = src[i], d = src[i + 1];
    if (c === '/' && d === '*') {
      var e = src.indexOf('*/', i + 2), stop = e < 0 ? n : e + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue;
    }
    if (c === '/' && d === '/') {
      var e2 = src.indexOf('\n', i), stop2 = e2 < 0 ? n : e2;
      out += src.slice(i, stop2).replace(/[^\n]/g, ' '); i = stop2; continue;
    }
    if (c === '"' || c === "'") {
      var j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === BSLASH) j++; j++; }
      var stop3 = Math.min(j + 1, n);
      out += new Array(stop3 - i + 1).join(' '); i = stop3; continue;
    }
    out += c; i++;
  }
  return out;
}
// Same walk, but string literals survive: the message-key and printf checks need them.
function stripComments(src) {
  var out = '', i = 0, n = src.length;
  while (i < n) {
    var c = src[i], d = src[i + 1];
    if (c === '/' && d === '*') {
      var e = src.indexOf('*/', i + 2), stop = e < 0 ? n : e + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue;
    }
    if (c === '/' && d === '/') {
      var e2 = src.indexOf('\n', i), stop2 = e2 < 0 ? n : e2;
      out += src.slice(i, stop2).replace(/[^\n]/g, ' '); i = stop2; continue;
    }
    if (c === '"' || c === "'") {
      var j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === BSLASH) j++; j++; }
      var stop3 = Math.min(j + 1, n);
      out += src.slice(i, stop3); i = stop3; continue;
    }
    out += c; i++;
  }
  return out;
}
function lineOf(src, idx) { return src.slice(0, idx).split('\n').length; }

var cSrc = read('src/c/main.c');
var jsSrc = read('src/pkjs/index.js');
var c = strip(cSrc);

console.log('\n--- C, in place of a compiler ---');

// ---- 1. no static function may be used above its declaration ----
var defs = {}, protos = {}, m;
var sigRe = /^[ \t]*static\b[\w\s\*]*?(\w+)\s*\(([^)]*)\)\s*(\{|;)/gm;
while ((m = sigRe.exec(c))) {
  if (m[3] === ';') protos[m[1]] = 1;
  else if (!(m[1] in defs)) defs[m[1]] = lineOf(c, m.index);
}
var early = [], callRe = /\b(\w+)\s*\(/g;
while ((m = callRe.exec(c))) {
  var name = m[1], ln = lineOf(c, m.index);
  if ((name in defs) && !(name in protos) && ln < defs[name])
    early.push(name + '() at line ' + ln + ', defined at ' + defs[name]);
}
check(Object.keys(defs).length + ' static functions, none used above its declaration',
      early.length === 0, early.join(' | '));

// ---- 1b. ...and the same for file-scope VARIABLES ----
// The function check missed this one and it cost a build: s_north_pts was declared
// beside the path it belongs to, 200 lines below the draw code that fills it.
var vars = {}, vm2;
var varRe = /^[ \t]*static\s+(?:const\s+)?[A-Za-z_][\w\s\*]*?\b(s_[a-z_0-9]+|[A-Z][A-Z_0-9]+)\s*(?:\[[^\]]*\])?\s*(?:=|;)/gm;
while ((vm2 = varRe.exec(c))) {
  if (!(vm2[1] in vars)) vars[vm2[1]] = lineOf(c, vm2.index);
}
var earlyVars = [];
Object.keys(vars).forEach(function (name) {
  var re = new RegExp('\\b' + name + '\\b', 'g'), mm3;
  while ((mm3 = re.exec(c))) {
    var ln = lineOf(c, mm3.index);
    if (ln < vars[name]) {
      earlyVars.push(name + ' at line ' + ln + ', declared at ' + vars[name]);
      break;
    }
  }
});
check(Object.keys(vars).length + ' file-scope variables, none used above its declaration',
      earlyVars.length === 0, earlyVars.join(' | '));

// ---- 2. brace and paren balance ----
var b = (c.match(/\{/g) || []).length - (c.match(/\}/g) || []).length;
var p = (c.match(/\(/g) || []).length - (c.match(/\)/g) || []).length;
check('main.c braces and parens balance', b === 0 && p === 0, 'braces ' + b + ', parens ' + p);

// ---- 3. printf argument counts ----
// This file builds four multi-line report strings with snprintf; a missing argument is
// undefined behaviour on the watch and invisible here otherwise. Count conversions in
// the concatenated literal against the commas that follow it at depth 1.
var cCode = stripComments(cSrc);
var bad = [], callIdx = 0;
while ((callIdx = cCode.indexOf('snprintf(', callIdx)) !== -1) {
  var i = callIdx + 'snprintf('.length, depth = 1, args = 1, fmt = '', inStr = false, start = i;
  for (; i < cCode.length && depth > 0; i++) {
    var ch = cCode[i];
    if (inStr) {
      if (ch === BSLASH) { i++; continue; }
      if (ch === '"') { inStr = false; continue; }
      fmt += ch; continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 1) args++;
  }
  var convs = (fmt.match(/%[-+ #0-9.]*[a-zA-Z]/g) || []).filter(function (s) { return s !== '%%'; }).length;
  var expected = convs + 3;                 // buf, size, fmt
  if (args !== expected)
    bad.push('line ' + lineOf(cCode, callIdx) + ': ' + convs + ' conversions but ' +
             (args - 3) + ' value args');
  callIdx = start;
  callIdx = i;
}
check('every snprintf has one argument per conversion', bad.length === 0, bad.join(' | '));

// GTextOverflowModeFill is documented to turn newlines into spaces. The help screen
// shipped with its five lines run together because of it.
var glued = [];
(cCode.match(/graphics_draw_text\([\s\S]*?\);/g) || []).forEach(function (call) {
  if (/GTextOverflowModeFill|TrailingEllipsis/.test(call) && /\\n/.test(call)) glued.push(call.slice(0, 60)); });
check('no multi-line text is drawn in a mode that joins the lines', glued.length === 0, glued.join(' | '));

console.log('\n--- JS ---');
['src/pkjs/index.js', 'src/pkjs/png.js', 'src/pkjs/quant.js',
 'src/pkjs/tiles.js', 'src/pkjs/inflate.js'].forEach(function (f) {
  var err = '';
  try { new vm.Script(read(f), { filename: f }); } catch (e) { err = e.message; }
  check(f + ' parses', err === '', err);
});

// Every pkjs file has to be ES5. The SDK bundles them with **webpack 1.15** and no
// transpiler, so one arrow function anywhere fails the build after the C has already
// compiled. Comments and quoted strings are blanked first, or a backtick in prose
// would read as a template literal.
['src/pkjs/index.js', 'src/pkjs/tiles.js', 'src/pkjs/quant.js', 'src/pkjs/png.js',
 'src/pkjs/inflate.js'].forEach(function (f) {
  var src = strip(read(f));
  var es6 = [];
  if (/=>/.test(src)) es6.push('arrow function');
  if (/\.\.\./.test(src)) es6.push('spread');
  if (/`/.test(src)) es6.push('template literal');
  if (/\bconst\s/.test(src)) es6.push('const');
  if (/\blet\s/.test(src)) es6.push('let');
  if (/\bclass\s/.test(src)) es6.push('class');
  if (/\bfor\s*\([^;)]*\bof\b/.test(src)) es6.push('for...of');
  if (/\)\s*=\s*\{\}\s*\)/.test(src)) es6.push('default parameter');
  check(f + ' is ES5 only', es6.length === 0, es6.join(', '));
});

console.log('\n--- cross-file invariants ---');

// ---- 4. message keys must line up on both sides ----
var jsCode = stripComments(jsSrc);   // strings kept
var jsBare = strip(jsSrc);           // strings blanked
// Keys the watch deliberately never reads. (Empty since the bench was retired.)
var JS_ONLY = {};
var cKeys = {}, jsKeys = {};
(cCode.match(/MESSAGE_KEY_(\w+)/g) || []).forEach(function (k) { cKeys[k.slice(12)] = 1; });
// Quoted keys need the strings kept; bare ones must NOT come from strings, or prose
// such as "require FAILED: ..." reads as a message key.
(jsCode.match(/"([A-Z][A-Z0-9_]{2,})"\s*[:\]]/g) || []).forEach(function (s) { jsKeys[s.split('"')[1]] = 1; });
(jsBare.match(/[{,]\s*([A-Z][A-Z0-9_]{2,})\s*:/g) || []).forEach(function (s) { jsKeys[s.replace(/[^A-Z0-9_]/g, '')] = 1; });
(jsBare.match(/\.([A-Z][A-Z0-9_]{2,})\s*=[^=]/g) || []).forEach(function (s) { jsKeys[s.slice(1).split(/\s*=/)[0]] = 1; });
// Properties of the message objects only. The companion aliases e.payload to p,
// so looking for "payload.KEY" alone would miss every command it handles - but
// matching every ALL_CAPS property would swallow module constants like
// tiles.LAYERS, so the receiver has to be one of the message variables.
(jsBare.match(/\b(?:p|payload|msg|first|out)\.([A-Z][A-Z0-9_]{2,})\b/g) || [])
  .forEach(function (s) { jsKeys[s.split('.')[1]] = 1; });
var orphan = Object.keys(cKeys).filter(function (k) { return !(k in jsKeys); });
check(Object.keys(cKeys).length + ' message keys in main.c, all known to the phone',
      orphan.length === 0, orphan.join(', '));
var stray = Object.keys(jsKeys).filter(function (k) { return !(k in cKeys) && !(k in JS_ONLY); });
check(Object.keys(jsKeys).length + ' keys used on the phone, none the watch never reads',
      stray.length === 0, stray.join(', '));

// ---- 4b. ...and the build has to be told about all of them ----
// This is what broke the first real build: MESSAGE_KEY_* expands from
// build/include/message_keys.auto.h, which waf generates from package.json. A key that
// is not declared there is simply an undeclared identifier, and -Werror is on.
var pkg = JSON.parse(read('package.json'));
var declared = {};
((pkg.pebble || {}).messageKeys || []).forEach(function (k) { declared[k] = 1; });
var used = Object.keys(cKeys).concat(Object.keys(jsKeys), Object.keys(JS_ONLY));
var missing = used.filter(function (k) { return !(k in declared); });
check(Object.keys(declared).length + ' message keys declared in package.json, covering every key used',
      missing.length === 0, 'missing: ' + missing.join(', '));
var unusedKeys = Object.keys(declared).filter(function (k) { return used.indexOf(k) === -1; });
check('no message key is declared and then never used', unusedKeys.length === 0, unusedKeys.join(', '));
// The phone refuses any host that is not declared, so the tile server has to be.
var hosts = {}, asked = [];
(stripComments(read('src/pkjs/tiles.js') + jsSrc).match(/https?:\/\/[a-z0-9.-]+/g) || []).forEach(function (u) { hosts[u.split('//')[1]] = 1; });
((pkg.pebble || {}).usesPermissions || []).forEach(function (q) {
  if (q.name === 'Internet') asked = asked.concat((q.parameters || {}).domains || []); });
check('every host the phone code calls is a declared Internet domain, and no other',
      Object.keys(hosts).sort().join() === asked.sort().join(), Object.keys(hosts) + ' vs ' + asked);
check('enableMultiJS is on (five pkjs files rely on require)',
      (pkg.pebble || {}).enableMultiJS === true);
check('emery is a build target', ((pkg.pebble || {}).targetPlatforms || []).indexOf('emery') >= 0,
      JSON.stringify((pkg.pebble || {}).targetPlatforms));

// ---- 4c. the two version strings must agree ----
// The runtime marker for "did this file actually get re-pasted into CloudPebble".
var cVer = (cCode.match(/#define\s+APP_VERSION\s+"([^"]+)"/) || [])[1];
var jsVer = (jsCode.match(/JS_VERSION\s*=\s*'([^']+)'/) || [])[1];
check('main.c and index.js carry the same version', !!cVer && cVer === jsVer,
      cVer + ' vs ' + jsVer);

// ---- 5. the palette lives in two languages ----
// main.c blits through PAL16/PAL4; quant.js quantizes into them. If they drift, the
// watch paints the right indices in the wrong colours and nothing reports an error.
var quant = require('../src/pkjs/quant');
function cArray(name) {
  var re = new RegExp(name + '\\[\\d*\\]\\s*=\\s*\\{([^}]*)\\}');
  var mm = cCode.match(re);
  if (!mm) return null;
  return mm[1].split(',').map(function (s) { return s.trim(); })
              .filter(Boolean).map(function (s) { return parseInt(s, 16); });
}
function h(v) { return (v === undefined ? '??' : v.toString(16)); }
var fromC = cArray('s_pal'), fromJs = quant.palette(0, 4).colors;
check('the default palette in main.c matches quant.js',
      !!fromC && fromC.length === fromJs.length &&
      fromC.every(function (v, i) { return v === fromJs[i]; }),
      fromC ? ('c=' + fromC.map(h).join(' ') + '  js=' + fromJs.map(h).join(' ')) : 'not found');

// ---- 6. frame geometry must agree ----
var W = parseInt((cCode.match(/#define\s+FW\s+(\d+)/) || [])[1], 10);
var H = parseInt((cCode.match(/#define\s+FH\s+(\d+)/) || [])[1], 10);
var jsW = parseInt((jsCode.match(/var\s+W\s*=\s*(\d+)/) || [])[1], 10);
var jsH = parseInt((jsCode.match(/H\s*=\s*(\d+)/) || [])[1], 10);
check('index.js agrees with main.c on the screen size', W === jsW && H === jsH,
      W + 'x' + H + ' vs ' + jsW + 'x' + jsH);
check('frame is the emery screen, 200x228', W === 200 && H === 228, W + 'x' + H);
check('4bpp row bytes agree with quant.js', quant.rowBytes(W, 4) === W / 2, '' + quant.rowBytes(W, 4));
check('2bpp row bytes agree with quant.js', quant.rowBytes(W, 2) === W / 4, '' + quant.rowBytes(W, 2));

// ---- 7. every SDK name main.c uses has to exist ----
// This is the one the compiler stand-in was missing, and it cost a build: the SDK
// has GCornerBottomLeft for one corner and GCornersBottom for a pair, and
// "GCornersBottomLeft" is neither. test/sdk_symbols.txt is the API index scraped
// from developer.repebble.com; it is a whitelist, so being over-inclusive is free.
var sdk = {};
read('test/sdk_symbols.txt').split('\n').forEach(function (l) {
  l = l.trim(); if (l && l.charAt(0) !== '#') sdk[l] = 1;
});
// Names main.c defines for itself: #defines, enum constants, statics, its struct.
var local = { Frame: 1 };
(cCode.match(/#define\s+(\w+)/g) || []).forEach(function (s) { local[s.split(/\s+/)[1]] = 1; });
Object.keys(defs).forEach(function (k) { local[k] = 1; });
(c.match(/enum\s*\{([^}]*)\}/g) || []).forEach(function (blk) {
  (blk.match(/\b([A-Za-z_]\w*)\b/g) || []).forEach(function (nm) { local[nm] = 1; });
});
(c.match(/static\s+(?:const\s+)?[A-Za-z_][\w\s\*]*?\b(\w+)\s*(?:\[[^\]]*\])?\s*(?:=|;|\[)/g) || [])
  .forEach(function (s) {
    var mm = s.match(/(\w+)\s*(?:\[[^\]]*\])?\s*(?:=|;|\[)\s*$/);
    if (mm) local[mm[1]] = 1;
  });
// C library names the SDK docs do not index (they have no underscore to catch).
var CLIB = { malloc: 1, free: 1, memcpy: 1, memset: 1, memmove: 1, strncpy: 1, strcpy: 1,
             strlen: 1, strcmp: 1, snprintf: 1, time: 1, abs: 1, main: 1, sizeof: 1,
             defined: 1,
             if: 1, for: 1, while: 1, switch: 1, return: 1, else: 1, do: 1, case: 1 };
// Supplied by the compiler rather than the SDK headers; this is the exact set the
// emery build prints on its command line.
var BUILD_DEFINES = ('NULL RELEASE PBL_PLATFORM_EMERY PBL_COLOR PBL_RECT PBL_ROUND PBL_BW ' +
  'PBL_MICROPHONE PBL_SMARTSTRAP PBL_SMARTSTRAP_POWER PBL_HEALTH PBL_COMPASS PBL_TOUCH ' +
  'PBL_RGB_BACKLIGHT PBL_SPEAKER PBL_DISPLAY_WIDTH PBL_DISPLAY_HEIGHT PBL_SDK_3 PBL_API_EXISTS')
  .split(' ');
BUILD_DEFINES.forEach(function (d) { local[d] = 1; });

var unknownCalls = [], mm2;
var callRe2 = /\b([a-z][a-z0-9_]*)\s*\(/g;
while ((mm2 = callRe2.exec(c))) {
  var fn = mm2[1];
  if (local[fn] || CLIB[fn] || sdk[fn]) continue;
  if (unknownCalls.indexOf(fn) === -1) unknownCalls.push(fn + '() line ' + lineOf(c, mm2.index));
}
check('every function main.c calls exists in the SDK index', unknownCalls.length === 0,
      unknownCalls.join(', '));

// ---- 8. no name is used that nothing declares ----
// The rest of what a compiler would say first. For every function: each bare name in
// its body has to be a parameter, a local, a file-scope name or something the SDK has.
var KEYWORDS = ('if else for while do switch case default break continue return sizeof static const ' +
  'struct enum typedef void int char bool true false long short unsigned signed ' +
  'uint8_t int8_t uint16_t int16_t uint32_t int32_t uint64_t int64_t size_t time_t tm').split(' ');
var fileNames = {};
KEYWORDS.concat(Object.keys(CLIB), Object.keys(local), Object.keys(vars)).forEach(function (n) { fileNames[n] = 1; });
c.split('\n').forEach(function (l) {          // file-scope lists: static int a, b[2], *c = 0;
  if (!/^static\b[^()]*;/.test(l)) return;
  l.replace(/\[[^\]]*\]|\{[^}]*\}/g, '').split(/[;]/)[0].split(',').forEach(function (part) {
    var nm2 = part.split('=')[0].match(/(\w+)\s*$/); if (nm2) fileNames[nm2[1]] = 1;
  });
});
var undeclared = [], fnRe = /^(?:static\s+)?[\w \*]+?\b(\w+)\(([^;{]*)\)\s*\{/gm, fm;
while ((fm = fnRe.exec(c))) {
  var at = fm.index + fm[0].length, dep = 1, end = at;
  while (end < c.length && dep) { if (c[end] === '{') dep++; else if (c[end] === '}') dep--; end++; }
  var body = c.slice(at, end), names = {};
  fm[2].split(',').forEach(function (a) { var q = a.match(/(\w+)\s*$/); if (q) names[q[1]] = 1; });
  // "Type a = f(x, y), *b;" - drop everything nested, then every comma part declares one.
  var flat = body; for (var pass2 = 0; pass2 < 6; pass2++) flat = flat.replace(/\([^()]*\)|\[[^\[\]]*\]/g, ' ');
  (flat.match(/(?:^|[;{}:(])\s*(?:static\s+)?(?:const\s+)?[A-Za-z_]\w*\s*(?:\*+\s*|\s)(?!=)[A-Za-z_]\w*\s*(?=[=;,])[^;]*/g) || [])
    .forEach(function (d) {
      if (/^\W*(return|case|goto)\b/.test(d)) return;
      d.replace(/\{[^}]*\}/g, '').split(',').forEach(function (part) {
        var q = part.split('=')[0].match(/(\w+)\s*$/); if (q) names[q[1]] = 1; });
    });
  (body.match(/for\s*\(\s*int\s+(\w+)/g) || []).forEach(function (d) { names[d.match(/(\w+)$/)[1]] = 1; });
  var idRe = /(\.|->)?\s*\b([A-Za-z_]\w*)\b/g, im;
  while ((im = idRe.exec(body))) {
    var id = im[2];
    if (im[1] || names[id] || fileNames[id] || sdk[id] || local[id] || id.indexOf('MESSAGE_KEY_') === 0) continue;
    if (/^(defined|endif|undef|Tuple|Layer|Window)$/.test(id)) continue;
    undeclared.push(id + ' in ' + fm[1] + '() line ' + lineOf(c, at + im.index)); names[id] = 1;
  }
}
check('no function uses a name nothing declares', undeclared.length === 0, undeclared.join(', '));

var unknownConsts = [];
var constRe = /\b(G[A-Z]\w+|[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)*)\b/g;
while ((mm2 = constRe.exec(c))) {
  var nm = mm2[1];
  if (local[nm] || sdk[nm] || nm.indexOf('MESSAGE_KEY_') === 0) continue;
  if (unknownConsts.indexOf(nm) === -1) unknownConsts.push(nm + ' line ' + lineOf(c, mm2.index));
}
check('every SDK constant and G-type main.c names exists', unknownConsts.length === 0,
      unknownConsts.join(', '));

var pass = rows.filter(Boolean).length;
console.log('\n' + pass + '/' + rows.length + (pass === rows.length ? ' OK\n' : ' <-- FAILURES\n'));
console.log('keys for the CloudPebble project settings: ' + Object.keys(cKeys).sort().join(' ') + '\n');
process.exit(pass === rows.length ? 0 : 1);
