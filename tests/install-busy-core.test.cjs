// Fork: installs asked for while the core was busy vanished. The page asks the core for the install,
// and the catch-up let go of any install the core didn't list after a few seconds, even one whose
// request the core hadn't picked up yet: clicking Install (or a bulk Install) did nothing. And every
// install let go read the whole Library again, so a busy core was asked for more and more of it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
const from = app.indexOf('const INSTALL_FNS = [];');
const to = app.indexOf('setInterval(catchUpInstalls, 2000);');
const catchUp = app.slice(from, to) + '\nthis.catchUpInstalls = catchUpInstalls;';
const ago = (ms) => Date.now() - ms;

function page(jobs) {
  const notes = [], c = { refreshed: 0 };
  const ctx = vm.createContext({
    S: { jobs }, ENDED: {}, window: {}, console,
    T: { event: { listen: () => {} } },
    invoke: async (cmd, args) => { if (cmd === 'ui_note') notes.push(args.text); return cmd === 'install_jobs' ? [] : null; },
    refreshState: async () => { c.refreshed++; },
    render: () => {},
  });
  vm.runInContext(catchUp, ctx);
  return { ctx, notes, c };
}

test('an install the core has not picked up yet is kept, not let go', async () => {
  const jobs = { g: { id: 'g', phase: 'prepare', done: 0, total: 0, at: ago(10000), asking: true } };
  const p = page(jobs);
  await p.ctx.catchUpInstalls();
  assert.ok(jobs.g, 'still waiting as Getting Ready');
  assert.equal(p.c.refreshed, 0);
  assert.deepEqual(p.notes, []);
  assert.ok(Date.now() - jobs.g.at < 1000, 'looked at again only after another quiet spell');
});

test('once the core answered and does not have it, it is let go as before', async () => {
  const jobs = { g: { id: 'g', phase: 'prepare', done: 0, total: 0, at: ago(10000) } };
  const p = page(jobs);
  await p.ctx.catchUpInstalls();
  assert.equal(jobs.g, undefined);
  assert.equal(p.c.refreshed, 1);
});

test('every way an install is asked for marks it as asked until the core answers', () => {
  const start = app.slice(app.indexOf('async function startInstall('), app.indexOf('// An update to the version the update check found'));
  assert.match(start, /S\.jobs\[id\] = \{ id, phase: 'prepare', done: 0, total: 0, at: Date\.now\(\), asking: true \};/);
  assert.match(start, /finally \{ if \(S\.jobs\[id\]\) delete S\.jobs\[id\]\.asking; \}/);
  const resume = app.slice(app.indexOf('function resumeDl('), app.indexOf('function resumeDl(') + 600);
  assert.match(resume, /asking: true/);
  const pick = app.slice(app.indexOf('const go = (file) =>'), app.indexOf('const go = (file) =>') + 500);
  assert.match(pick, /asking: true/);
});

// ---- one get_state at a time ----
function stateCtx() {
  const c = { reads: 0, open: [] };
  const ctx = vm.createContext({ c });
  vm.runInContext(`async function refreshState() { c.reads++; await new Promise((r) => c.open.push(r)); }`, ctx);
  const block = app.slice(app.indexOf('// Fork: one get_state at a time.'), app.indexOf('async function loadCatalog('));
  vm.runInContext(block, ctx);
  return { ctx, c };
}
const tick = () => new Promise((r) => setImmediate(r));

test('reads asked for while one is on its way become one more read, not one each', async () => {
  const { ctx, c } = stateCtx();
  const first = vm.runInContext('refreshState()', ctx);
  const later = [1, 2, 3, 4, 5].map(() => vm.runInContext('refreshState()', ctx));
  assert.equal(c.reads, 1);
  c.open.shift()();
  await first;
  await tick();
  assert.equal(c.reads, 2, 'one more read for all five');
  c.open.shift()();
  await Promise.all(later);
  assert.equal(c.reads, 2);
  // Quiet again: the next one reads straight away.
  const again = vm.runInContext('refreshState()', ctx);
  assert.equal(c.reads, 3);
  c.open.shift()();
  await again;
});

test('a read that fails does not stop the next one', async () => {
  const c = { reads: 0 };
  const ctx = vm.createContext({ c });
  vm.runInContext(`async function refreshState() { c.reads++; if (c.reads === 1) { await null; throw new Error('busy'); } }`, ctx);
  vm.runInContext(app.slice(app.indexOf('// Fork: one get_state at a time.'), app.indexOf('async function loadCatalog(')), ctx);
  const first = vm.runInContext('refreshState()', ctx);
  const second = vm.runInContext('refreshState()', ctx);
  await assert.rejects(first);
  await second;
  assert.equal(c.reads, 2);
});
