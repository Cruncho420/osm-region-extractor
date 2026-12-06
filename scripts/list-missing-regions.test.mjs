/**
 * PURPOSE: Prove the gap listing of a monthly run never fails the run and never invents or hides a gap.
 * RESPONSIBILITY: Runs list-missing-regions.sh against a fake `gh` and a small region list; checks the outputs it writes.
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

const script = fileURLToPath(new URL('./list-missing-regions.sh', import.meta.url));
const scriptsDir = fileURLToPath(new URL('.', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'list-missing-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const regions = join(dir, 'regions.json');
writeFileSync(regions, JSON.stringify({ regions: [{ id: 'aa' }, { id: 'bb' }, { id: 'cc' }] }));
const page = join(dir, 'page.json');
writeFileSync(page, JSON.stringify({ artifacts: [{ name: 'aa', expired: false }, { name: 'cc', expired: false }, { name: 'bb', expired: true }] }));
const calls = join(dir, 'calls');
writeFileSync(join(dir, 'gh'), `#!/bin/bash
n=$(( $(cat "${calls}" 2>/dev/null || echo 0) + 1 )); echo $n > "${calls}"
[ "$n" -le "\${FAKE_GH_FAILS:-0}" ] && { echo "HTTP 503" >&2; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = "-q" ] && { jq -r "$2" "${page}"; exit 0; }; shift; done
exit 3
`);
chmodSync(join(dir, 'gh'), 0o755);

function gap(fails, extraEnv = {}) {
  writeFileSync(calls, '0');
  const out = join(dir, 'out');
  writeFileSync(out, '');
  const r = spawnSync('bash', [script], {
    cwd: join(scriptsDir, '..'), encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', GITHUB_OUTPUT: out, REGIONS_FILE: regions,
      ARTIFACT_LIST_PAUSE: '0', FAKE_GH_FAILS: String(fails), ...extraEnv },
  });
  const outputs = Object.fromEntries(readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { ...r, outputs, calls: Number(readFileSync(calls, 'utf8')) };
}

test('a working listing names the regions without a result (an expired result counts as missing)', () => {
  const r = gap(0);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.outputs, { matrix: '["bb"]', count: '1' });
});

test('a listing that keeps failing does not fail the job and reports no regions to retry', () => {
  const r = gap(99);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.outputs, { matrix: '[]', count: '0' });
  assert.equal(r.calls, 6, 'about five minutes of tries: six tries, a pause between each');
  assert.match(r.stderr, /::warning::/);
});

test('five failed tries and a sixth that answers still gives the real gap', () => {
  const r = gap(5);
  assert.deepEqual(r.outputs, { matrix: '["bb"]', count: '1' });
  assert.equal(r.calls, 6);
});

test('a code error in the gap script warns loudly and reports nothing to retry', () => {
  const r = gap(0, { REGIONS_FILE: join(dir, 'no-such-file.json') });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.outputs, { matrix: '[]', count: '0' });
  assert.match(r.stderr, /::warning::[^\n]*gap script/);
});

test('in a full outage (more regions missing than the cap) no region is retried, and the run says why', () => {
  writeFileSync(page, JSON.stringify({ artifacts: [{ name: 'aa', expired: false }] }));
  try {
    const capped = gap(0, { MAX_RETRY_REGIONS: '1' });
    assert.deepEqual(capped.outputs, { matrix: '[]', count: '0' });
    assert.match(capped.stderr, /::warning::[^\n]*2 regions[^\n]*more than 1/);
    assert.deepEqual(gap(0, { MAX_RETRY_REGIONS: '2' }).outputs, { matrix: '["bb","cc"]', count: '2' });
  } finally {
    writeFileSync(page, JSON.stringify({ artifacts: [{ name: 'aa', expired: false }, { name: 'cc', expired: false }, { name: 'bb', expired: true }] }));
  }
});
