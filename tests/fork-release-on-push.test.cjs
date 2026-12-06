// Fork: anything pushed to fork main is built and published as the Latest release, so installed
// fork builds update to it by themselves (.github/workflows/fork-sync.yml, docs/FORK.md).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const wf = fs.readFileSync(path.join(__dirname, '../.github/workflows/fork-sync.yml'), 'utf8');
const lib = fs.readFileSync(path.join(__dirname, '../src-tauri/src/lib.rs'), 'utf8');

test('a push to main starts the release workflow', () => {
  assert.match(wf, /\n  push:\n    branches: \[main\]\n/);
});

test('docs-only pushes make no release', () => {
  assert.match(wf, /paths-ignore:\n      - '\*\*\.md'\n      - 'docs\/\*\*'/);
});

test('a push publishes the pushed commit unless it is already the Latest release', () => {
  assert.match(wf, /\(github\.event_name == 'push' && steps\.released\.outputs\.skip != 'true'\)/);
  assert.match(wf, /releases\/latest" --jq \.target_commitish/);
});

test('installed builds read the fork\'s Latest release', () => {
  assert.match(lib, /releases\/latest\/download\/version\.json/);
});
