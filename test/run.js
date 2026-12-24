// All Node-runnable tests.  node test/run.js
var cp = require('child_process'), path = require('path');
var files = ["check_source.js", "test_decode.js", "test_tiles.js", "test_app_js.js", "test_field.js"];
var bad = 0;
files.forEach(function (f) {
  console.log('\n================ ' + f + ' ================');
  var r = cp.spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' });
  if (r.status !== 0) bad++;
});
console.log(bad ? '\n' + bad + ' file(s) FAILED\n' : '\nall good\n');
process.exit(bad ? 1 : 0);
