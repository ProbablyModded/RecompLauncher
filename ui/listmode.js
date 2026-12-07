'use strict';
// Fork: the Library and the Catalog as a list. One row per game, in columns (the recomp, the game
// it's of, its console, version, size, status…), sortable by any of them, with a tick on each row
// and actions for every game ticked: Add to Library, Add and Install, Update and Remove.
//
// The covers pick games too: Ctrl+click (Cmd+click on a Mac) picks a cover or lets it go,
// Shift+click picks every cover from the last one, Ctrl+A picks them all and Escape lets them all
// go. While any are picked, a bar with the same actions stays at the bottom of the page.
//
// The actions go through the launcher's own paths (startInstall, updateGame, saveToLibrary,
// uninstallNow in app.js), so what one does for many is what it does for one: Data Hoarder Mode
// downloads what's added, updates follow the usual update flow, and nothing is installed that the
// player didn't ask for. Ticking a row redraws only the ticks and the bar, never the page, so the
// Catalog's scroll stays where it is (see scroll-lock.js).

const LV = {
  // The ids ticked, per view. Kept through filters and searches; the actions only take the ticked
  // games the list shows right now.
  pick: { library: new Set(), discover: new Set() },
  // A column the player sorted by ({ k, dir }), or null for the page's own order.
  sort: { library: null, discover: null },
  // The row ticked last, for Shift+click.
  last: { library: '', discover: '' },
  // The rows as last drawn, in order: what Select All and the actions read.
  rows: { library: [], discover: [] },
};

const lvOn = (view) => !!(((S.settings && S.settings.ui) || {}).list_views || {})[view];

// A row: the Library's own entry ({ g, a, saved, n }) as it is, a Catalog game as { a }.
const lvRow = (view, x) => (view === 'library' ? x : { a: x });
const lvId = (r) => r.a.id;
// A Catalog row by game stands for that game's leading recomp: the recomp column names it.
const lvRecomp = (r) => (r.a._game ? (byId(r.a.id) || r.a).name : r.a.name);

// Where a game stands, in a word, from the same status() its buttons come from.
const LV_STATES = ['running', 'busy', 'paused', 'settingup', 'uninstalling', 'update', 'installed', 'saved', 'get', 'soon', 'nobuild'];
function lvState(r) {
  const st = status(r.a);
  if (st === 'get') return isSaved(r.a.id) ? 'saved' : 'get';
  return st;
}
function lvStateText(k) {
  if (k === 'running') return t('Playing now');
  if (k === 'busy') return t('Downloading…');
  if (k === 'paused') return t('Paused');
  if (k === 'settingup') return t('Its setup is open');
  if (k === 'uninstalling') return t('Uninstalling…');
  if (k === 'update') return t('Update ready');
  if (k === 'installed') return t('Installed');
  if (k === 'saved') return t('Not installed');
  if (k === 'soon') return t('Coming soon');
  if (k === 'nobuild') return tf('No {os} version yet', { os: OS_NAME[S.os] || S.os });
  return t('Not in Library');
}

// The version a row shows: the one installed, or the newest the catalog has.
function lvVersion(r, view) {
  const v = view === 'library' && !r.saved && r.g ? r.g.tag : storeVersion(r.a);
  return v ? verText(v) : '';
}
function lvReleased(r) {
  const d = r.a.released ? Date.parse(r.a.released) : NaN;
  return isNaN(d) ? 0 : d;
}
const lvPlayed = (r) => (r.g && !r.saved && r.g.last_played) || 0;
function lvPlayedText(r) {
  if (lvPlayed(r)) return ago(lvPlayed(r));
  return r.g && !r.saved ? t('Not played yet') : '';
}

// Each column: its heading, its cell's text, and what it sorts by (a number or a text; empty last).
const LV_COLS = {
  name: { head: () => t('Recomp'), text: lvRecomp, key: lvRecomp },
  game: { head: () => t('Original game'), text: (r) => r.a.game || '', key: (r) => r.a.game || '' },
  origin: { head: () => t('Console'), text: (r) => originName(r.a.origin), key: (r) => originName(r.a.origin) },
  dev: { head: () => t('Developer'), text: (r) => r.a.author || '', key: (r) => r.a.author || '' },
  ver: { head: () => t('Version'), text: lvVersion, key: lvVersion },
  size: { head: () => t('Size'), text: (r) => r.a.size || '', key: (r) => parseSize(r.a.size) },
  released: { head: () => t('Released'), text: (r) => (r.a.released ? date(r.a.released) : ''), key: lvReleased },
  status: { head: () => t('Status'), text: (r) => lvStateText(lvState(r)), key: (r) => LV_STATES.indexOf(lvState(r)) + 1 },
  played: { head: () => t('Last played'), text: lvPlayedText, key: lvPlayed },
};
const LV_VIEW_COLS = {
  library: ['name', 'game', 'origin', 'ver', 'size', 'status', 'played'],
  discover: ['name', 'game', 'origin', 'dev', 'ver', 'size', 'released', 'status'],
};
// Columns whose biggest value reads best first the first time they're picked.
const LV_DESC_FIRST = ['size', 'released', 'played'];

// The rows in the column's order. Empty values go last either way, and ties keep the page's order.
function lvSorted(view, rows) {
  const s = LV.sort[view];
  const col = s && LV_COLS[s.k];
  if (!col) return rows;
  const dir = s.dir === 'desc' ? -1 : 1;
  const keyed = rows.map((r, i) => ({ r, i, v: col.key(r, view) }));
  const empty = (v) => v === '' || v === 0 || v == null;
  keyed.sort((x, y) => {
    if (empty(x.v) !== empty(y.v)) return empty(x.v) ? 1 : -1;
    const c = typeof x.v === 'number' && typeof y.v === 'number' ? x.v - y.v : String(x.v).localeCompare(String(y.v), undefined, { numeric: true, sensitivity: 'base' });
    return c * dir || x.i - y.i;
  });
  return keyed.map((x) => x.r);
}
// Next order for a column: up, down, then back to the page's own.
function lvNextSort(cur, k) {
  const first = LV_DESC_FIRST.includes(k) ? 'desc' : 'asc';
  if (!cur || cur.k !== k) return { k, dir: first };
  if (cur.dir === first) return { k, dir: first === 'asc' ? 'desc' : 'asc' };
  return null;
}

// What the ticked games can do. Each list holds ids the matching action takes: a recomp with
// several games installs and uninstalls once (parentId).
// Install puts any of them that aren't in the Library yet there first (addInstall): Add and Install.
// Remove uninstalls the installed ones and takes the ones only added (not installed) out of the
// Library (forget).
function lvCan(rows) {
  const install = new Set(), update = new Set(), add = new Set(), remove = new Set(), forget = new Set(), addInstall = new Set();
  for (const r of rows) {
    const id = r.a.id, st = status(r.a);
    if (st === 'get') install.add(parentId(id));
    if (st === 'update') update.add(parentId(id));
    if (st === 'installed' || st === 'update') remove.add(parentId(id));
    // Coming Soon games are saved the same way (Save on their page).
    const addable = (st === 'get' || st === 'soon') && !isSaved(id) && !S.library[id] && !r.a.custom;
    if (addable) add.add(id);
    if (addable && st === 'get') addInstall.add(id);
    if ((st === 'get' || st === 'soon') && isSaved(id) && !S.library[id]) forget.add(id);
  }
  return { install: [...install], update: [...update], add: [...add], uninstall: [...remove], forget: [...forget], addInstall: [...addInstall] };
}
const lvPicked = (view) => LV.rows[view].filter((r) => LV.pick[view].has(lvId(r)));

// ---------- drawing ----------
const LV_LIST_ICO = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><rect x="3.5" y="4.5" width="3" height="3" rx=".6"/><rect x="3.5" y="10.5" width="3" height="3" rx=".6"/><rect x="3.5" y="16.5" width="3" height="3" rx=".6"/></svg>';
const LV_GRID_ICO = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/></svg>';
function lvToggle(view) {
  const on = lvOn(view);
  const label = on ? t('Show as covers') : t('Show as a list');
  return `<button type="button" class="btn lv-toggle${on ? ' on' : ''}" data-act="ls-view" data-k="${view}" aria-pressed="${on}" aria-label="${esc(label)}" title="${esc(label)}">${on ? LV_GRID_ICO : LV_LIST_ICO}<span>${esc(on ? t('Covers') : t('List'))}</span></button>`;
}

function lvRowHtml(view, r) {
  const id = lvId(r), on = LV.pick[view].has(id), st = lvState(r);
  const name = lvRecomp(r);
  const cells = LV_VIEW_COLS[view].map((k) => {
    if (k === 'name') return `<td class="lv-name"><button type="button" class="lv-open" data-act="open" data-id="${esc(id)}" title="${esc(name)}">${esc(name)}</button></td>`;
    if (k === 'status') return `<td class="lv-st st-${st}">${esc(lvStateText(st))}</td>`;
    return `<td class="lv-${k}">${esc(LV_COLS[k].text(r, view))}</td>`;
  }).join('');
  const box = `<input type="checkbox" data-act="ls-pick" data-id="${esc(id)}"${on ? ' checked' : ''} aria-label="${esc(tf('Select {name}', { name }))}">`;
  return `<tr class="lv-r${on ? ' on' : ''}" data-key="lv:${esc(id)}" data-act="ls-pick" data-id="${esc(id)}"><td class="lv-c">${box}</td><td class="lv-art">${r.a.cover ? pic(thumbOf(r.a.cover, 160), '', 'loading="lazy"') : ''}</td>${cells}</tr>`;
}
function lvHead(view) {
  const s = LV.sort[view];
  return LV_VIEW_COLS[view].map((k) => {
    const dir = s && s.k === k ? s.dir : '';
    const aria = dir ? ` aria-sort="${dir === 'asc' ? 'ascending' : 'descending'}"` : '';
    const arrow = dir ? `<i class="lv-arrow" aria-hidden="true">${dir === 'asc' ? '▲' : '▼'}</i>` : '';
    return `<th class="lv-${k}"${aria}><button type="button" data-act="ls-sort" data-k="${k}" data-v="${view}">${esc(LV_COLS[k].head())}${arrow}</button></th>`;
  }).join('');
}
function lvBar(view, covers) {
  const rows = LV.rows[view], picked = lvPicked(view), n = picked.length;
  const can = lvCan(picked);
  const btn = (k, label, cls = '') => `<button type="button" class="btn sm${cls}" data-act="ls-${k}" data-v="${view}">${esc(label)}</button>`;
  const act = (k, label, cls = '') => (can[k].length ? btn(k, label, cls) : '');
  const num = (k) => ({ n: fmtNum(can[k].length) });
  const say = n ? tn(n, '1 selected', '{n} selected') : t('Tick games to act on several at once');
  const help = covers ? ` title="${esc(t('Ctrl+click a cover to pick it, Shift+click to pick a run of them, Esc to let them all go'))}"` : '';
  const install = can.addInstall.length ? tf('Add and Install ({n})', num('install')) : tf('Install ({n})', num('install'));
  const removeN = can.uninstall.length + can.forget.length;
  const remove = removeN ? btn('uninstall', tf('Remove ({n})', { n: fmtNum(removeN) }), ' danger') : '';
  return `<span class="lv-n"${help}>${esc(say)}</span>`
    + `<button type="button" class="btn sm" data-act="ls-all" data-v="${view}"${rows.length && n < rows.length ? '' : ' disabled'}>${esc(tf('Select All ({n})', { n: fmtNum(rows.length) }))}</button>`
    + `<button type="button" class="btn sm" data-act="ls-none" data-v="${view}"${n ? '' : ' disabled'}>${esc(t('Select None'))}</button>`
    + `<span class="lv-acts">${act('add', tf('Add to Library ({n})', num('add')))}${act('install', install, ' main')}${act('update', tf('Update ({n})', num('update')), ' main')}${remove}</span>`;
}
// The tick in the heading: on when every row is ticked, half when some are.
function lvAllBox(view) {
  const n = lvPicked(view).length, all = n > 0 && n === LV.rows[view].length;
  return `<input type="checkbox" data-act="ls-allbox" data-v="${view}"${all ? ' checked' : ''} aria-label="${esc(t('Select All'))}">`;
}

// The Catalog draws a page of rows at a time, like its covers (DISCOVER_PAGE in app.js).
function lvView(view, list) {
  const rows = lvSorted(view, list.map((x) => lvRow(view, x)));
  LV.rows[view] = rows;
  if (!rows.length) return `<div class="empty"><p>${esc(t('Nothing matches.'))}</p></div>`;
  const shown = view === 'discover' ? Math.min(S.dshow || DISCOVER_PAGE, rows.length) : rows.length;
  const more = shown < rows.length ? '<div class="more" aria-hidden="true"></div>' : '';
  return `<div class="lv" data-lv="${view}"><div class="lv-bar" data-key="lv-bar-${view}">${lvBar(view)}</div>`
    + `<div class="lv-scroll"><table class="lv-t"><thead><tr><th class="lv-c">${lvAllBox(view)}</th><th class="lv-art"><span class="sr">${esc(t('Covers'))}</span></th>${lvHead(view)}</tr></thead>`
    + `<tbody>${rows.slice(0, shown).map((r) => lvRowHtml(view, r)).join('')}</tbody></table></div>${more}</div>`;
}
// The Catalog's next page of rows, as the bottom of the list nears (moreDiscover).
function lvMore() {
  const body = $('#dlist .lv tbody');
  if (!body) return;
  const rows = LV.rows.discover;
  const from = Math.min(S.dshow || DISCOVER_PAGE, rows.length), to = Math.min(from + DISCOVER_PAGE, rows.length);
  if (to <= from) return;
  S.dshow = to;
  body.insertAdjacentHTML('beforeend', rows.slice(from, to).map((r) => lvRowHtml('discover', r)).join(''));
  if (to >= rows.length) { const more = $('#dlist .lv > .more'); if (more) more.remove(); }
  watchMore();
}

// Ticks changed: only the ticks, the rows' highlight and the bar are drawn again, in place.
function lvPaint(view) {
  const box = $(`.lv[data-lv="${view}"]`);
  if (!box) return lvPaintCovers(view);
  const bar = $('.lv-bar', box);
  // The focused button keeps its focus when it's still there after the bar is drawn again.
  const focused = document.activeElement && bar.contains(document.activeElement) ? document.activeElement.dataset.act : '';
  bar.innerHTML = lvBar(view);
  if (focused) { const b = $(`[data-act="${focused}"]:not([disabled])`, bar); if (b) b.focus({ preventScroll: true }); }
  const head = $('thead .lv-c', box);
  if (head) {
    head.innerHTML = lvAllBox(view);
    const n = lvPicked(view).length;
    $('input', head).indeterminate = n > 0 && n < LV.rows[view].length;
  }
  for (const tr of $$('tbody tr[data-id]', box)) {
    const on = LV.pick[view].has(tr.dataset.id);
    tr.classList.toggle('on', on);
    const cb = $('input[type="checkbox"]', tr);
    if (cb) cb.checked = on;
  }
}

// ---------- picking covers ----------
// The page whose covers can be picked: the Library or the Catalog, shown as covers.
function lvCovView() {
  const v = S.view === 'library' ? 'library' : S.view === 'discover' ? 'discover' : '';
  return v && !lvOn(v) ? v : '';
}
const lvBox = (view) => $(view === 'library' ? '#llist' : '#dlist');
// Whether a cover is drawn picked (tile() in app.js asks).
function lvTileSel(id) {
  const v = lvCovView();
  return !!v && LV.pick[v].has(id);
}
// Under the covers: the games they show, for Shift+click and Select All, and the bar for the ones
// picked. The bar is always there, hidden until a cover is picked, so picking draws nothing else.
function lvCovers(view, list) {
  LV.rows[view] = list.map((x) => lvRow(view, x));
  const n = lvPicked(view).length;
  return `<div class="lv-bar lv-fbar" data-lv-covers="${view}" data-key="lv-fbar-${view}"${n ? '' : ' hidden'}>${lvBar(view, true)}</div>`;
}
function lvPaintCovers(view) {
  const box = lvBox(view);
  if (!box) return;
  const bar = $(`.lv-fbar[data-lv-covers="${view}"]`, box);
  if (bar) {
    const focused = document.activeElement && bar.contains(document.activeElement) ? document.activeElement.dataset.act : '';
    bar.innerHTML = lvBar(view, true);
    bar.hidden = !lvPicked(view).length;
    if (focused && !bar.hidden) { const b = $(`[data-act="${focused}"]:not([disabled])`, bar); if (b) b.focus({ preventScroll: true }); }
  }
  for (const el of $$('.grid > .tile[data-id]', box)) {
    const on = LV.pick[view].has(el.dataset.id);
    el.classList.toggle('lv-sel', on);
    const b = $('.tile-b', el);
    if (b) { if (on) b.setAttribute('aria-pressed', 'true'); else b.removeAttribute('aria-pressed'); }
  }
}
// Ctrl+click (Cmd+click) or Shift+click on a cover picks it instead of opening it. True when it did.
function lvTileClick(e) {
  if (!(e.ctrlKey || e.metaKey || e.shiftKey)) return false;
  const view = lvCovView();
  const tile = view && e.target.closest && e.target.closest('.tile[data-id]');
  if (!tile || !tile.closest(`${view === 'library' ? '#llist' : '#dlist'} .grid`)) return false;
  e.preventDefault();
  lvPick(view, tile.dataset.id, e.shiftKey);
  lvPaint(view);
  return true;
}
window.lvTileClick = lvTileClick;
if (typeof document.addEventListener === 'function') {
  // Shift+click would also select the names' text.
  document.addEventListener('mousedown', (e) => {
    if ((e.shiftKey || e.ctrlKey || e.metaKey) && lvCovView() && e.target.closest && e.target.closest('#llist .tile, #dlist .tile')) e.preventDefault();
  });
  // Escape lets every picked game go; Ctrl+A picks every game shown. Covers and list alike, and
  // never while typing or with a window open.
  document.addEventListener('keydown', (e) => {
    const view = S.view === 'library' ? 'library' : S.view === 'discover' ? 'discover' : '';
    if (!view || document.querySelector('.scrim, .oob, .menu')) return;
    const el = e.target || {};
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || '') || el.isContentEditable) return;
    if (e.key === 'Escape' && LV.pick[view].size) {
      e.preventDefault();
      e.stopImmediatePropagation();
      LV.pick[view].clear();
      return lvPaint(view);
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'a' || e.key === 'A') && LV.rows[view].length) {
      e.preventDefault();
      e.stopImmediatePropagation();
      lvAll(view, true);
      lvPaint(view);
    }
  }, true);
}

// ---------- ticking ----------
// A click on a row or its tick: that one on or off. With Shift, every row from the last one
// clicked takes the same state.
function lvPick(view, id, shift) {
  const pick = LV.pick[view];
  const on = !pick.has(id);
  const ids = LV.rows[view].map(lvId);
  const from = ids.indexOf(LV.last[view]), to = ids.indexOf(id);
  const range = shift && from >= 0 && to >= 0 ? ids.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
  for (const x of range) { if (on) pick.add(x); else pick.delete(x); }
  LV.last[view] = id;
}
function lvAll(view, on) {
  const pick = LV.pick[view];
  for (const r of LV.rows[view]) { if (on) pick.add(lvId(r)); else pick.delete(lvId(r)); }
}

// ---------- the actions ----------
// Install for many: asked where once, when a single install would ask, then each goes the usual
// way (its own questions, such as a PC that may not run it, still come up one at a time).
// Games not in the Library yet are put there first, in one save (Add and Install).
async function lvInstall(ids, add = []) {
  let dir;
  if (asksWhere()) {
    dir = await lvWhere(ids.length);
    if (dir === null) return;
  }
  if (add.length) await saveToLibrary(add);
  for (const id of ids) await startInstall(id, dir);
}
function lvWhere(n) {
  return new Promise((done) => {
    loadLibs().then(() => {
      let answered = false;
      const html = `<h2>${esc(tn(n, 'Where should 1 game go?', 'Where should these {n} games go?'))}</h2>
        <p>${esc(t('Each game gets its own folder in your Recomp Library. Updates always go to the same place, and you can move a game to another drive later.'))}</p>
        ${libChoices(S.libs || [])}
        <div class="acts"><button type="button" class="btn" data-x="no">${esc(t('Cancel'))}</button><button type="button" class="btn main" data-x="yes">${esc(t('Install here'))}</button></div>`;
      const m = modal(html, async (x, close) => {
        if (x.dataset.x !== 'yes') return;
        const pickDir = ($('input[name=lib]:checked', m) || {}).value || S.settings.library_dir;
        answered = true;
        close();
        await saveSettings({ asked_location: true });
        done(pickDir);
      }, t('Choose where to install'));
      // Closed any other way (Cancel, Escape, outside): nothing installs.
      new MutationObserver((_, o) => { if (!m.isConnected) { o.disconnect(); if (!answered) done(null); } }).observe(document.body, { childList: true });
    });
  });
}
async function lvUpdate(ids) {
  for (const id of ids) await updateGame(id);
}
async function lvAdd(ids) {
  await saveToLibrary(ids);
  render(true);
  toast(tn(ids.length, '1 game is in your Library. Install it whenever you like.', '{n} games are in your Library. Install them whenever you like.'));
}
// Remove for many: one question for all of them. The installed ones are uninstalled, saying what
// each one's Uninstall would; the ones only added (forget) leave the Library. Installed games that
// would stay in the Library under Not Installed can leave it too (#lv-out, on by default).
function lvUninstall(ids, forget = [], view = '') {
  const games = ids.map((id) => S.library[id]).filter(Boolean);
  const gone = forget.filter((id) => !S.library[id]);
  if (!games.length && !gone.length) return;
  const n = games.length + gone.length;
  const own = games.some(ownFolder);
  const stay = games.filter((g) => staysInLibrary(g.id)).map((g) => g.id);
  const nameOf = (id) => (byId(id) || {}).name || id;
  const names = [...games.map((g) => g.name), ...gone.map(nameOf)].map((x) => `<li>${esc(x)}</li>`).join('');
  const title = gone.length ? tn(n, 'Remove 1 game?', 'Remove {n} games?') : tn(n, 'Uninstall 1 game?', 'Uninstall {n} games?');
  const html = `<h2>${esc(title)}</h2>
    <ul class="lv-names">${names}</ul>
    ${gone.length && games.length ? `<p>${esc(tn(games.length, '1 of them is installed: it\'s uninstalled.', '{n} of them are installed: they\'re uninstalled.'))} ${esc(tn(gone.length, '1 isn\'t installed: it leaves your Library.', '{n} aren\'t installed: they leave your Library.'))}</p>` : ''}
    ${gone.length && !games.length ? `<p>${esc(tn(gone.length, 'It leaves your Library. Its downloads stay where they are.', 'They leave your Library. Their downloads stay where they are.'))}</p>` : ''}
    ${stay.length ? `<label><input type="checkbox" id="lv-out" checked> ${esc(tn(stay.length, 'Take 1 of them out of the Library too (otherwise it stays under Not Installed)', 'Take {n} of them out of the Library too (otherwise they stay under Not Installed)'))}</label>` : ''}
    ${own ? `<label><input type="checkbox" id="lv-del" checked> ${esc(t('Also delete their folders, saves and settings inside them too'))}</label><label><input type="checkbox" id="lv-keep" checked> ${esc(t('Keep a copy of their saves first, to put back if you install them again'))}</label>` : ''}
    <div class="acts"><button type="button" class="btn" data-x="no">${esc(t('Keep them'))}</button><button type="button" class="btn danger" data-x="yes">${esc(gone.length ? tn(n, 'Remove 1 Game', 'Remove {n} Games') : tn(n, 'Uninstall 1 Game', 'Uninstall {n} Games'))}</button></div>`;
  const m = modal(html, async (x, close) => {
    if (x.dataset.x !== 'yes') return;
    const del = !!($('#lv-del', m) || {}).checked, keep = !!($('#lv-keep', m) || {}).checked;
    const out = !!($('#lv-out', m) || {}).checked;
    close();
    if (view) { LV.pick[view].clear(); lvPaint(view); }
    // Each one deletes its folder only where its own window would offer to (ownFolder).
    for (const g of games) await uninstallNow(g.id, del && ownFolder(g), keep, true);
    const leave = [...gone, ...(out ? stay : [])];
    if (leave.length) { await forgetGames(leave); render(true); }
    if (gone.length) toast(tn(n, '1 game is removed.', '{n} games are removed.'));
    else toast(tn(games.length, '1 game is uninstalled.', '{n} games are uninstalled.'));
  }, gone.length ? t('Remove') : t('Uninstall'));
  // The safe answer has the focus, as in the one-game window.
  const no = $('[data-x="no"]', m);
  if (no) no.focus();
  const delBox = $('#lv-del', m), keepBox = $('#lv-keep', m);
  if (delBox && keepBox) delBox.addEventListener('change', () => { keepBox.disabled = !delBox.checked; });
}

async function lvRun(a, el, e) {
  const view = el.dataset.v || (el.closest('.lv') || {}).dataset?.lv || (S.view === 'library' ? 'library' : 'discover');
  if (a === 'ls-view') {
    const k = el.dataset.k, views = Object.assign({}, ((S.settings.ui || {}).list_views) || {});
    views[k] = !views[k];
    await saveUi({ list_views: views }, true);
    return render(true);
  }
  if (a === 'ls-sort') {
    LV.sort[view] = lvNextSort(LV.sort[view], el.dataset.k);
    const box = view === 'library' ? $('#llist') : $('#dlist');
    if (box) return morphList(box, view === 'library' ? libraryGrid() : discoverGrid());
    return render(true);
  }
  if (a === 'ls-pick') {
    lvPick(view, el.dataset.id, !!(e && e.shiftKey));
    return lvPaint(view);
  }
  if (a === 'ls-allbox') {
    lvAll(view, lvPicked(view).length < LV.rows[view].length);
    return lvPaint(view);
  }
  if (a === 'ls-all' || a === 'ls-none') {
    lvAll(view, a === 'ls-all');
    return lvPaint(view);
  }
  const can = lvCan(lvPicked(view));
  if (a === 'ls-uninstall') return lvUninstall(can.uninstall, can.forget, view);
  // The ticks go once an action is under way: the rows show each game's new state.
  LV.pick[view].clear();
  lvPaint(view);
  if (a === 'ls-install') return lvInstall(can.install, can.addInstall);
  if (a === 'ls-update') return lvUpdate(can.update);
  if (a === 'ls-add') return lvAdd(can.add);
}
window.lvAct = async (a, el, e) => {
  try { await lvRun(a, el, e); } catch (err) { fail(err); render(true); }
};
