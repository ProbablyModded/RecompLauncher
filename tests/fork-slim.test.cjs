// Fork (slim): no Home, no Big Picture mode, no account or sign-in, and fewer Settings sections.
// Also pictures that fail while the PC is busy installing are asked for again instead of dropped.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const app = read('ui/app.js');
const html = read('ui/index.html');
const line = (name) => app.match(new RegExp(`^const ${name} = .*$`, 'm'))[0];
const fn = (name) => app.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))[0];

function context(extra = {}) {
  const c = vm.createContext(Object.assign({ t: (s) => s, setTimeout: () => 0 }, extra));
  vm.runInContext(['SLIM', 'startPages', 'startPageOf', 'RETRY_AFTER'].map(line).join('\n'), c);
  vm.runInContext(fn('retryLater'), c);
  return c;
}

test('the sidebar has no Home, Big Picture or sign-in button, and Big Picture is not loaded', () => {
  assert.doesNotMatch(html, /data-go="home"/);
  assert.doesNotMatch(html, /id="acc-btn"/);
  assert.doesNotMatch(html, /data-act="tv"/);
  assert.doesNotMatch(html, /<script src="tv\.js"><\/script>/);
  // Achievements only work signed in: without an account the page was a Sign In button.
  assert.doesNotMatch(html, /data-go="achievements"/);
  assert.match(html, /data-go="library"/);
  assert.match(html, /data-go="settings"/);
});

test('the Settings sections Nick asked to remove are hidden, with Big Picture mode', () => {
  const c = context();
  const gone = vm.runInContext('[...SLIM.sections].sort()', c);
  assert.deepEqual([...gone], ['about', 'account', 'beta', 'bigpicture', 'report', 'reviews'].sort());
});

test('Opens On offers the Library and the Catalog, and an older Home or Library choice opens the Library', () => {
  const c = context();
  const run = (code) => vm.runInContext(code, c);
  assert.deepEqual(JSON.parse(JSON.stringify(run('startPages()'))), [['', 'Library'], ['discover', 'Catalog']]);
  assert.equal(run('startPageOf({})'), '');
  assert.equal(run("startPageOf({ start_page: 'library' })"), '');
  assert.equal(run("startPageOf({ start_page: 'discover' })"), 'discover');
});

test('the launcher starts on the Library, not Home', () => {
  assert.match(app, /view: \(typeof SLIM === 'object' && SLIM\.home\) \? 'library' : 'home'/);
  assert.match(app, /if \(view === 'home' && \(typeof SLIM === 'object' && SLIM\.home\)\) view = 'library';/);
  // Defined before the state that reads it.
  assert.ok(app.indexOf('const SLIM = {') < app.indexOf('const S = {'));
});

test('a picture that failed is asked for again a few times, then let go', () => {
  const c = context();
  const im = { isConnected: true, dataset: {}, getAttribute: () => 'rlimg://x', loading: 'lazy' };
  let tries = 0;
  while (c.retryLater(im)) tries++;
  assert.equal(tries, vm.runInContext('RETRY_AFTER.length', c));
});

test('a picture already gone from the page, or drawn inline, is not asked for again', () => {
  const c = context();
  assert.equal(c.retryLater({ isConnected: false, dataset: {}, getAttribute: () => 'rlimg://x' }), false);
  assert.equal(c.retryLater({ isConnected: true, dataset: {}, getAttribute: () => 'data:image/png;base64,' }), false);
});

test('a failed picture waits for its retries only while something installs', () => {
  assert.match(app, /if \(busyNow\(\) && retryLater\(img\)\) return;/);
});

test('the core never starts Big Picture or reads a sign-in', () => {
  const slim = read('src-tauri/src/slim.rs');
  assert.match(slim, /pub const NO_BIG_PICTURE: bool = true;/);
  assert.match(slim, /pub const NO_ACCOUNT: bool = true;/);
  const cloud = read('src-tauri/src/cloud.rs');
  assert.match(cloud, /fn load\(dir: &Path\) -> Option<Account> \{\n[^]*?if crate::slim::NO_ACCOUNT && !cfg!\(test\) \{\n        return None;/);
});
