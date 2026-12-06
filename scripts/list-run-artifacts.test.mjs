/**
 * PURPOSE: Prove the listing of a run's result files survives a short API hiccup and ignores expired files.
 * RESPONSIBILITY: Runs list-run-artifacts.sh against a fake `gh` that fails on demand and applies the real filter with jq.
 * DEPENDENCIES: bash, jq, node.
 * CONSUMERS: npm test and Scripts Tests GitHub workflow.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./list-run-artifacts.sh', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'list-artifacts-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const fixture = join(dir, 'page.json');
writeFileSync(fixture, JSON.stringify({ artifacts: [
  { name: 'aa', expired: false }, { name: 'bb', expired: true }, { name: 'search-aa', expired: false },
] }));
const calls = join(dir, 'calls');
// The fake applies the -q filter it was given to the fixture, so the real filter is what is tested.
writeFileSync(join(dir, 'gh'), `#!/bin/bash
n=$(( $(cat "${calls}" 2>/dev/null || echo 0) + 1 )); echo $n > "${calls}"
[ "$n" -le "\${FAKE_GH_FAILS:-0}" ] && { echo "HTTP 502" >&2; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = "-q" ] && { jq -r "$2" "${fixture}"; exit 0; }; shift; done
exit 3
`);
chmodSync(join(dir, 'gh'), 0o755);

function list(fails, extra = {}) {
  writeFileSync(calls, '0');
  const r = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', ARTIFACT_LIST_PAUSE: '0', FAKE_GH_FAILS: String(fails), ...extra },
  });
  return { ...r, calls: Number(readFileSync(calls, 'utf8')) };
}

test('two failed listings are tried again and the third answers', () => {
  const r = list(2);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls, 3);
  assert.deepEqual(r.stdout.trim().split('\n'), ['aa', 'search-aa']);
});

test('a listing that fails three times in a row fails, and is not tried a fourth time', () => {
  const r = list(99);
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, 3);
});

test('an expired result does not count as present', () => {
  const names = list(0).stdout.split('\n');
  assert.ok(names.includes('aa') && !names.includes('bb'));
});

test('the number of tries can be raised, and the pause is chosen by the caller', () => {
  const r = list(5, { ARTIFACT_LIST_TRIES: '6' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls, 6);
  const none = list(99, { ARTIFACT_LIST_TRIES: '6' });
  assert.notEqual(none.status, 0);
  assert.equal(none.calls, 6);
});
