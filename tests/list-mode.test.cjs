// Fork: the Library and Catalog list view (ui/listmode.js). The real file runs in a sandbox with the
// little of app.js it reads, and the actions are checked by what they ask app.js to do.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '../ui', f), 'utf8');
const app = read('app.js');
const fn = (name) => app.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const line = (name) => app.match(new RegExp(`^const ${name} = [^\\n]*`, 'm'))[0];

// A made-up catalog: each game's state is what status() says, as app.js works it out.
function context(games, extra = {}) {
  const byIdMap = new Map(games.map((a) => [a.id, a]));
  const calls = [];
  const tf = (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));
  const ctx = vm.createContext(Object.assign({
    S: { settings: { ui: { list_views: { library: true, discover: true }, saved: {} } }, library: {}, os: 'windows', dshow: 0, view: 'discover' },
    t: (s) => s, tf, tn: (n, one, many) => tf(n === 1 ? one : many, { n }), fmtNum: String,
    esc: (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    status: (a) => a.st || 'get', byId: (id) => byIdMap.get(id), parentId: (id) => (byIdMap.get(id) || {}).parent || id,
    originName: (o) => o || '', storeVersion: (a) => a.version || '', verText: (v) => 'v' + v,
    parseSize: (s) => (s ? parseFloat(s) : 0), date: (s) => s, ago: () => 'today', OS_NAME: { windows: 'Windows' },
    pic: () => '<img>', thumbOf: (u) => u, DISCOVER_PAGE: 2,
    $: () => null, $$: () => [], document: { activeElement: null, body: {} }, window: {},
    render: () => calls.push(['render']), toast: (s) => calls.push(['toast', s]), fail: (e) => { throw e; },
    watchMore: () => {}, ownFolder: (g) => !!g.own, staysInLibrary: () => false,
    saveToLibrary: async (ids) => calls.push(['save', ids]),
    startInstall: async (id, dir) => calls.push(['install', id, dir]),
    updateGame: async (id) => calls.push(['update', id]),
    uninstallNow: async (id, del, keep, quiet) => calls.push(['uninstall', id, del, keep, quiet]),
    asksWhere: () => false, calls,
  }, extra));
  ctx.S.settings.ui.saved = Object.assign({}, extra.saved || {});
  ctx.isSaved = (id) => !!ctx.S.settings.ui.saved[id];
  vm.runInContext(read('listmode.js') + '\nthis.LV = LV;', ctx);
  ctx.lvAct = ctx.window.lvAct;
  return ctx;
}
const rowsOf = (games) => games.map((a) => ({ a }));

test('a game not in the Library can be installed and added', () => {
  const c = context([{ id: 'a' }]);
  const can = c.lvCan(rowsOf([{ id: 'a' }]));
  assert.deepEqual([...can.install], ['a']);
  assert.deepEqual([...can.add], ['a']);
  assert.deepEqual([...can.uninstall], []);
});

test('a game already added but not installed is offered Install, not Add', () => {
  const c = context([{ id: 'a' }], { saved: { a: 1 } });
  const can = c.lvCan(rowsOf([{ id: 'a' }]));
  assert.deepEqual([...can.install], ['a']);
  assert.deepEqual([...can.add], []);
});

test('an installed game is offered Uninstall only', () => {
  const c = context([{ id: 'a', st: 'installed' }]);
  const can = c.lvCan(rowsOf([{ id: 'a', st: 'installed' }]));
  assert.deepEqual([...can.uninstall], ['a']);
  assert.deepEqual([...can.install, ...can.add, ...can.update], []);
});

test('a game with an update ready is offered Update and Uninstall', () => {
  const g = { id: 'a', st: 'update' };
  const can = context([g]).lvCan(rowsOf([g]));
  assert.deepEqual([...can.update], ['a']);
  assert.deepEqual([...can.uninstall], ['a']);
});

test('a running or downloading game is offered nothing', () => {
  const games = [{ id: 'a', st: 'running' }, { id: 'b', st: 'busy' }];
  const can = context(games).lvCan(rowsOf(games));
  assert.deepEqual([...can.install, ...can.add, ...can.update, ...can.uninstall], []);
});

test('a Coming Soon game can be added (saved) but not installed', () => {
  const g = { id: 'a', st: 'soon' };
  const can = context([g]).lvCan(rowsOf([g]));
  assert.deepEqual([...can.add], ['a']);
  assert.deepEqual([...can.install], []);
});

test('two games of one recomp install and uninstall once', () => {
  const games = [{ id: 'r:1', parent: 'r', st: 'installed' }, { id: 'r:2', parent: 'r', st: 'installed' }];
  const can = context(games).lvCan(rowsOf(games));
  assert.deepEqual([...can.uninstall], ['r']);
});

test('sorting by size puts the biggest first and games with no size last', () => {
  const games = [{ id: 'a', size: '2 GB' }, { id: 'b' }, { id: 'c', size: '9 GB' }];
  const c = context(games);
  c.LV.sort.discover = c.lvNextSort(null, 'size');
  assert.deepEqual(c.lvSorted('discover', rowsOf(games)).map((r) => r.a.id), ['c', 'a', 'b']);
});

test('sorting by name is A to Z, then Z to A, then the page\'s own order', () => {
  let s = context([]).lvNextSort(null, 'name');
  assert.equal(s.dir, 'asc');
  s = context([]).lvNextSort(s, 'name');
  assert.equal(s.dir, 'desc');
  assert.equal(context([]).lvNextSort(s, 'name'), null);
});

test('Shift+click ticks every row between the last one and this one', () => {
  const games = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: id }));
  const c = context(games);
  c.lvView('library', games.map((a) => ({ a, g: { id: a.id } })));
  c.lvPick('library', 'a', false);
  c.lvPick('library', 'c', true);
  assert.deepEqual([...c.LV.pick.library].sort(), ['a', 'b', 'c']);
});

test('the Catalog list draws a page of rows at a time', () => {
  const games = ['a', 'b', 'c'].map((id) => ({ id, name: id }));
  const html = context(games).lvView('discover', games);
  assert.equal((html.match(/<tr class="lv-r/g) || []).length, 2);
  assert.match(html, /class="more"/);
});

test('the list shows the columns: recomp, original game, console, version, size and status', () => {
  const g = { id: 'a', name: 'Zelda64Recomp', game: 'Majora\'s Mask', origin: 'N64', version: '1.2', size: '1 GB' };
  const html = context([g]).lvView('discover', [g]);
  for (const cell of ['Zelda64Recomp', 'Majora&#39;s Mask', 'N64', 'v1.2', '1 GB', 'Not in Library']) assert.ok(html.includes(cell), cell);
  for (const head of ['Recomp', 'Original game', 'Console', 'Version', 'Size', 'Status']) assert.ok(html.includes(`>${head}<`), head);
});

test('ticking a row never redraws the page', async () => {
  const games = [{ id: 'a', name: 'a' }];
  const c = context(games);
  c.lvView('discover', games);
  await c.lvAct('ls-pick', { dataset: { id: 'a', v: 'discover' }, closest: () => null }, {});
  assert.ok(c.LV.pick.discover.has('a'));
  assert.deepEqual(c.calls, []);
});

test('Add to Library for many saves them all at once', async () => {
  const games = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }, { id: 'c', name: 'c', st: 'installed' }];
  const c = context(games);
  c.lvView('discover', games);
  c.lvAll('discover', true);
  await c.lvAct('ls-add', { dataset: { v: 'discover' }, closest: () => null }, {});
  assert.equal(JSON.stringify(c.calls.filter((x) => x[0] === 'save')), JSON.stringify([['save', ['a', 'b']]]));
});

test('Install for many installs each one, in the list\'s order', async () => {
  const games = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }];
  const c = context(games);
  c.lvView('discover', games);
  c.lvAll('discover', true);
  await c.lvAct('ls-install', { dataset: { v: 'discover' }, closest: () => null }, {});
  assert.deepEqual(c.calls.filter((x) => x[0] === 'install'), [['install', 'a', undefined], ['install', 'b', undefined]]);
});

test('Install for many asks where once, and installs nothing when that is cancelled', async () => {
  const games = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }];
  const c = context(games, { asksWhere: () => true });
  c.lvWhere = async () => null;
  c.lvView('discover', games);
  c.lvAll('discover', true);
  await c.lvAct('ls-install', { dataset: { v: 'discover' }, closest: () => null }, {});
  assert.deepEqual(c.calls.filter((x) => x[0] === 'install'), []);
});

test('Uninstall for many waits for the player to say yes', async () => {
  const games = [{ id: 'a', name: 'a', st: 'installed' }];
  let answer = null;
  const c = context(games, { modal: (html, onClick) => { answer = onClick; return { isConnected: true }; } });
  c.S.library = { a: { id: 'a', name: 'A', own: true } };
  c.lvView('library', games.map((a) => ({ a, g: c.S.library.a })));
  c.lvAll('library', true);
  await c.lvAct('ls-uninstall', { dataset: { v: 'library' }, closest: () => null }, {});
  assert.deepEqual(c.calls.filter((x) => x[0] === 'uninstall'), []);
  assert.equal(typeof answer, 'function');
});

test('Uninstall for many uninstalls each one once the player says yes, quietly, then says how many', async () => {
  const games = [{ id: 'a', name: 'a', st: 'installed' }, { id: 'b', name: 'b', st: 'update' }];
  let answer = null;
  const box = () => ({ checked: true, addEventListener: () => {} });
  const boxes = { '#lv-del': box(), '#lv-keep': box() };
  const c = context(games, { modal: (html, onClick) => { answer = onClick; return {}; }, $: (sel) => boxes[sel] || null });
  c.S.library = { a: { id: 'a', name: 'A', own: true }, b: { id: 'b', name: 'B', own: false } };
  c.lvView('library', games.map((a) => ({ a, g: c.S.library[a.id] })));
  c.lvAll('library', true);
  await c.lvAct('ls-uninstall', { dataset: { v: 'library' }, closest: () => null }, {});
  await answer({ dataset: { x: 'yes' } }, () => {});
  // b's folder isn't the launcher's own: it stays, as its own Uninstall window would leave it.
  assert.deepEqual(c.calls.filter((x) => x[0] === 'uninstall'), [['uninstall', 'a', true, true, true], ['uninstall', 'b', false, true, true]]);
  assert.deepEqual(c.calls.filter((x) => x[0] === 'toast'), [['toast', '2 games are uninstalled.']]);
});

// ---- app.js: the paths the list's actions go through ----

test('Add to Library, for one or many, saves the list that wakes Data Hoarder Mode', async () => {
  const saves = [];
  let hoards = 0;
  const ctx = vm.createContext({ S: { settings: { ui: { saved: { old: 1 }, found_saved: ['b'], found_skip: ['a'] }, hoarder: true } }, Date, Object,
    saveSettings: async (patch) => { saves.push(patch); }, invoke: async (c) => { if (c === 'hoard_now') hoards++; }, accountId: () => '' });
  vm.runInContext([line('saved'), line('saveUi'), line('hoardNow'), fn('saveToLibrary')].join('\n'), ctx);
  await vm.runInContext("saveToLibrary(['a', 'b'])", ctx);
  assert.equal(saves.length, 1);
  assert.deepEqual(Object.keys(saves[0].ui.saved).sort(), ['a', 'b', 'old']);
  assert.deepEqual(saves[0].ui.found_saved, []);
  assert.deepEqual(saves[0].ui.found_skip, []);
  assert.equal(hoards, 1);
});

test('one game\'s Add to Library goes through the same save', () => {
  assert.match(fn('addToLibrary'), /await saveToLibrary\(\[id\]\);/);
});

test('a single install and the list\'s Install ask where from the same rule', () => {
  assert.match(fn('startInstall'), /if \(dir === undefined && !S\.library\[id\] && asksWhere\(\)\) \{/);
});

test('a single Uninstall and the list\'s Uninstall do the same work', () => {
  assert.match(fn('confirmUninstall'), /uninstallNow\(id, del, keep\);/);
  assert.match(fn('uninstallNow'), /else if \(!quiet\) toast\(tf\('\{name\} is uninstalled\.'/);
});

test('the Library and the Catalog draw the list when it is on', () => {
  assert.match(fn('libraryGrid'), /if \(\(typeof lvOn === 'function' && lvOn\('library'\)\)\) return lvView\('library', list\);/);
  assert.match(fn('discoverGrid'), /lvOn\('discover'\)\) \? lvView\('discover', list\)/);
  assert.match(fn('moreDiscover'), /lvOn\('discover'\)\)\) return lvMore\(\);/);
});

test('the page loads the list view', () => {
  const html = read('index.html');
  assert.match(html, /<script src="listmode.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="listmode.css">/);
});

// ---- picking on the covers (Ctrl+click), Add and Install, Remove ----

test('Ctrl+click on a Library cover picks it instead of opening it; a plain click opens it', () => {
  const games = ['a', 'b', 'c'].map((id) => ({ id, name: id }));
  const c = context(games);
  c.S.view = 'library';
  c.S.settings.ui.list_views = {};
  c.lvCovers('library', games.map((a) => ({ a, g: { id: a.id } })));
  const tileEl = (id) => ({ dataset: { id }, closest: (sel) => (sel.includes('#llist') ? {} : null) });
  const ev = (id, mods = {}) => Object.assign({ target: { closest: () => tileEl(id) }, preventDefault() { this.stopped = true; } }, mods);
  const plain = ev('a');
  assert.equal(c.lvTileClick(plain), false);
  assert.equal(c.LV.pick.library.size, 0);
  const ctrl = ev('a', { ctrlKey: true });
  assert.equal(c.lvTileClick(ctrl), true);
  assert.ok(ctrl.stopped);
  assert.equal(c.lvTileClick(ev('c', { shiftKey: true })), true);
  assert.deepEqual([...c.LV.pick.library].sort(), ['a', 'b', 'c']);
  assert.ok(c.lvTileSel('b'));
});

test('the covers\' bar is hidden until a cover is picked', () => {
  const games = [{ id: 'a', name: 'a' }];
  const c = context(games);
  c.S.settings.ui.list_views = {};
  assert.match(c.lvCovers('discover', games), /class="lv-bar lv-fbar"[^>]* hidden>/);
  c.LV.pick.discover.add('a');
  assert.doesNotMatch(c.lvCovers('discover', games), / hidden>/);
});

test('Add and Install puts the games not in the Library there first, in one save, then installs each', async () => {
  const games = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }];
  const c = context(games, { saved: { b: 1 } });
  c.lvView('discover', games);
  c.lvAll('discover', true);
  assert.match(c.lvBar('discover'), /Add and Install \(2\)/);
  await c.lvAct('ls-install', { dataset: { v: 'discover' }, closest: () => null }, {});
  assert.equal(JSON.stringify(c.calls.filter((x) => x[0] === 'save' || x[0] === 'install').map((x) => x.slice(0, 2))), JSON.stringify([['save', ['a']], ['install', 'a'], ['install', 'b']]));
});

test('Remove takes games only added (not installed) out of the Library once the player says yes', async () => {
  const games = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b', st: 'installed' }];
  let answer = null;
  const forgot = [];
  const c = context(games, { saved: { a: 1 }, modal: (html, onClick) => { answer = onClick; return {}; }, forgetGames: async (ids) => forgot.push(...ids) });
  c.S.library = { b: { id: 'b', name: 'B' } };
  c.lvView('discover', games);
  c.lvAll('discover', true);
  assert.match(c.lvBar('discover'), /Remove \(2\)/);
  await c.lvAct('ls-uninstall', { dataset: { v: 'discover' }, closest: () => null }, {});
  assert.deepEqual(forgot, []);
  await answer({ dataset: { x: 'yes' } }, () => {});
  assert.deepEqual(forgot, ['a']);
  assert.deepEqual(c.calls.filter((x) => x[0] === 'uninstall').map((x) => x[1]), ['b']);
  assert.deepEqual(c.calls.filter((x) => x[0] === 'toast'), [['toast', '2 games are removed.']]);
});

test('the covers draw picked games and send Ctrl+clicks to the list code', () => {
  assert.match(fn('tile'), /lvTileSel\(a\.id\) \? ' lv-sel'/);
  assert.match(app, /if \(window\.lvTileClick && window\.lvTileClick\(e\)\) return;/);
  assert.match(fn('libraryGrid'), /lvCovers\('library', list\)/);
  assert.match(fn('discoverGrid'), /lvCovers\('discover', list\)/);
  assert.match(fn('removeFromLibrary'), /await forgetGames\(\[id\]\);/);
});

test('every place that scrolls shows a scrollbar', () => {
  const html = read('index.html'), css = read('scrollbars.css');
  assert.ok(html.indexOf('href="scrollbars.css"') > html.lastIndexOf('rel="stylesheet" href="listmode.css"'));
  assert.match(css, /\*:not\(#main\)\{scrollbar-width:auto !important\}/);
  assert.match(css, /:not\(#main\)::-webkit-scrollbar\{display:block !important/);
  // The page's own bar is measured shown, so a page that didn't scroll doesn't hide it for good.
  assert.doesNotMatch(read('scrollbar.js'), /\|\| !track\) \{ bar\.classList\.add\('none'\)/);
});
