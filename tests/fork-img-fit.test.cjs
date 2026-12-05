// Fork: pictures at the size they're shown, and the wiring that makes them load faster
// (ui/img-fit.js, src-tauri/src/imgfast.rs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const fit = read('ui/img-fit.js');
const app = read('ui/app.js');
const lib = read('src-tauri/src/lib.rs');
const media = read('src-tauri/src/media.rs');
const rust = read('src-tauri/src/imgfast.rs');

function fitOf() {
  const c = vm.createContext({});
  vm.runInContext(`${fit}\nthis.fitOf = fitOf;`, c);
  return c.fitOf;
}

test('a cover from anywhere is asked for at the next kept width', () => {
  const f = fitOf();
  assert.equal(f('https://cdn.example.com/cover.png', 300), 'https://cdn.example.com/cover.png#rlw=320');
  assert.equal(f('https://cdn.example.com/cover.png', 160), 'https://cdn.example.com/cover.png#rlw=160');
  assert.equal(f('https://cdn.example.com/cover.png', 9000), 'https://cdn.example.com/cover.png#rlw=1920');
});

test('data addresses, local files and marked addresses are left alone', () => {
  const f = fitOf();
  assert.equal(f('data:image/png;base64,AAAA', 300), 'data:image/png;base64,AAAA');
  assert.equal(f('local:C:/art/cover.png', 300), 'local:C:/art/cover.png');
  assert.equal(f('https://a.com/x.png#rlw=400', 300), 'https://a.com/x.png#rlw=400');
  assert.equal(f('', 300), '');
});

test('the window and the launcher keep the same widths', () => {
  const js = fit.match(/const FIT_W = \[([^\]]*)\]/)[1].replace(/\s/g, '');
  const rs = rust.match(/const WIDTHS: \[u32; \d+\] = \[([^\]]*)\]/)[1].replace(/\s/g, '');
  assert.equal(js, rs);
});

test('thumbOf uses the store\'s own small copies first, and img-fit for anything else', () => {
  const thumb = app.match(/^const thumbOf = .*$/m)[0];
  assert.match(thumb, /if \(m\) return `\$\{S\.thumbs\}\?f=/);
  assert.match(thumb, /typeof fitOf === 'function' \? fitOf\(webUrl\(u\), w\) : u/);
  const html = read('ui/index.html');
  assert.ok(html.indexOf('img-fit.js') > -1 && html.indexOf('img-fit.js') < html.indexOf('src="app.js"'));
});

test('rlimg pictures come through imgfast, and downloads take a turn per site', () => {
  assert.match(lib, /imgfast::serve\(&st\.http, &st\.dir\.join\("cache\/img"\), &url\)\.await/);
  assert.match(media, /let _slot = crate::imgfast::turn\(url\)\.await\?;/);
  assert.match(media, /crate::imgfast::AHEAD\.scope\(true, get\(&h, &d, &u\)\)/);
  assert.doesNotMatch(media, /Semaphore::const_new\(6\)/);
});
