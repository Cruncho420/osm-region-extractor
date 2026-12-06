/**
 * PURPOSE: Prove the retry passes of the monthly run pick up exactly the regions that have no result yet.
 * RESPONSIBILITY: A region that was refused and later succeeds leaves the list; one refused every time stays on it.
 * DEPENDENCIES: missing-regions.mjs and node.
 * CONSUMERS: npm test and Scripts Tests GitHub workflow.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./missing-regions.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'missing-regions-'));
const regions = join(dir, 'regions.json');
writeFileSync(regions, JSON.stringify({ regions: [{ id: 'aa' }, { id: 'bb' }, { id: 'cc' }] }));

/** What the workflow does after a pass: list the artifact names of the run, print the gap. */
function gapAfter(artifactNames) {
  const names = join(dir, `names-${Math.random()}.txt`);
  writeFileSync(names, artifactNames.join('\n'));
  const r = spawnSync(process.execPath, [script, regions, names], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('a region refused in the first pass is listed, and leaves the list once a later pass succeeds', () => {
  const afterFirst = gapAfter(['aa', 'cc', 'search-aa', 'search-bb']);
  assert.deepEqual(afterFirst, { matrix: ['bb'], count: 1 });
  const afterRetry = gapAfter(['aa', 'cc', 'bb']);
  assert.deepEqual(afterRetry, { matrix: [], count: 0 });
});

test('a region refused in every pass stays listed, so the last pass (and the release gate) still fail on it', () => {
  for (let pass = 1; pass <= 3; pass += 1) assert.deepEqual(gapAfter(['aa', 'cc']), { matrix: ['bb'], count: 1 });
});

test('a search artifact never counts as the region being done, and an empty run lists every region', () => {
  assert.deepEqual(gapAfter(['search-aa', 'search-bb', 'search-cc']).matrix, ['aa', 'bb', 'cc']);
  assert.equal(gapAfter([]).count, 3);
});
