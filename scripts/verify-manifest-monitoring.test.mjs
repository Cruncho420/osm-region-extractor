/**
 * PURPOSE: Keep the daily release check's retry-then-notify contract executable.
 * RESPONSIBILITY: (1) the check re-tests only the files that failed before it goes red; (2) the failure notifier
 *   names the daily check by its exact workflow name, ignores skipped runs, and still covers the monthly and
 *   routing workflows; (3) verify-release's --failed-out / --only flags behave (offline, local mode).
 * DEPENDENCIES: node:test, tsx (already a scripts/ dependency), the three workflow files as plain text.
 * CONSUMERS: npm test and the Scripts Tests GitHub workflow.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const wf = (name) => readFileSync(join(SCRIPTS, '..', '.github', 'workflows', name), 'utf8');
const verify = wf('verify-manifest.yml');
const notify = wf('notify-osm-failure.yml');
const nameOf = (text) => /^name:\s*(.+?)\s*$/m.exec(text)[1].replace(/^["']|["']$/g, '');

test('the failure notifier names the daily check by its exact workflow name', () => {
  // GitHub matches workflow_run.workflows against the other workflow's name: field. A rename breaks it silently.
  const listed = /workflows:\s*\[([^\]]*)\]/.exec(notify)[1].split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
  assert.ok(listed.includes(nameOf(verify)), `notifier does not list "${nameOf(verify)}"`);
});

test('the failure notifier still covers the monthly and routing workflows', () => {
  const listed = /workflows:\s*\[([^\]]*)\]/.exec(notify)[1];
  for (const w of ['osm-extract.yml', 'chain-valhalla-after-extract.yml', 'valhalla-tiles.yml']) {
    assert.ok(listed.includes(nameOf(wf(w))), `notifier lost ${nameOf(wf(w))}`);
  }
});

test('a skipped run is not a failure and sends nothing', () => {
  assert.match(notify, /conclusion != 'success' && github\.event\.workflow_run\.conclusion != 'skipped'/);
});

test('the daily check re-tests only the failed files once, after a wait, before it goes red', () => {
  assert.match(verify, /--failed-out/);
  assert.match(verify, /sleep 600/);
  assert.match(verify, /--only/);
  assert.ok(verify.indexOf('--failed-out') < verify.indexOf('sleep 600') && verify.indexOf('sleep 600') < verify.indexOf('--only'));
});

const MANIFEST = { version: '2026-01-01', regions: { 'aa-one': { sqliteSize: 1 }, 'bb-two': { sqliteSize: 1 } } };
test('--failed-out lists every failed label and --only re-tests just those', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-only-'));
  try {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(MANIFEST));
    const base = ['tsx', 'verify-release.ts', '--dir', dir];
    const first = spawnSync('npx', [...base, '--failed-out', join(dir, 'failed.txt')], { cwd: SCRIPTS, encoding: 'utf8', timeout: 120_000 });
    assert.equal(first.status, 1);
    assert.deepEqual(readFileSync(join(dir, 'failed.txt'), 'utf8').trim().split('\n').sort(), ['aa-one', 'bb-two']);

    writeFileSync(join(dir, 'only.txt'), 'bb-two\n');
    const second = spawnSync('npx', [...base, '--only', join(dir, 'only.txt')], { cwd: SCRIPTS, encoding: 'utf8', timeout: 120_000 });
    const out = `${second.stdout}${second.stderr}`;
    assert.equal(second.status, 1);
    assert.match(out, /Checked: 1 /);
    assert.match(out, /bb-two/);
    assert.doesNotMatch(out, /aa-one/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
