/**
 * PURPOSE: Keep the BUG-819 upstream-pressure and owner-notification workflow contract executable.
 * RESPONSIBILITY: Detect YAML edits that restore unsafe concurrency or silent terminal failures.
 * DEPENDENCIES: osm-extract.yml as plain text.
 * CONSUMERS: npm test and Scripts Tests GitHub workflow.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const workflowPath = fileURLToPath(new URL('../.github/workflows/osm-extract.yml', import.meta.url));
const workflow = readFileSync(workflowPath, 'utf8');
// The extract steps (and their two uploads) live in one local action shared by the first pass and the retry passes.
const extractAction = readFileSync(fileURLToPath(new URL('../.github/actions/extract-region/action.yml', import.meta.url)), 'utf8');
const failureWorkflow = readFileSync(fileURLToPath(new URL('../.github/workflows/notify-osm-failure.yml', import.meta.url)), 'utf8');
const testWorkflow = readFileSync(fileURLToPath(new URL('../.github/workflows/test-osm-notification.yml', import.meta.url)), 'utf8');

test('monthly extraction limits shared-upstream downloads to four', () => {
  assert.match(workflow, /max-parallel:\s*4\b/);
});

test('notification delivery test is isolated from the extraction workflow', () => {
  assert.doesNotMatch(workflow, /notification_test/);
  assert.match(testWorkflow, /name: Test OSM Discord Notification/);
  assert.doesNotMatch(testWorkflow, /extract|release/);
});

test('independent terminal monitor covers every non-success conclusion', () => {
  assert.match(failureWorkflow, /workflows: \["Monthly OSM Data Extraction", "Chain Valhalla Tiles After Monthly Extract", "Valhalla Graph Tiles \(Smoke\)", "Verify Latest Release Manifest"\]/);
  assert.match(failureWorkflow, /types: \[completed\]/);
  assert.match(failureWorkflow, /conclusion != 'success'/);
  assert.match(failureWorkflow, /actions: read/);
  assert.match(failureWorkflow, /contents: write/);
  assert.match(failureWorkflow, /actions\/runs\/\$RUN_ID\/jobs/);
  assert.match(failureWorkflow, /secrets\.OPS_SUPABASE_URL/);
  assert.match(failureWorkflow, /secrets\.OPS_SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(failureWorkflow, /jq -e '\.ok == true'/);
  assert.doesNotMatch(failureWorkflow, /\| head /);
  assert.match(failureWorkflow, /\[0:8\]/);
});

test('same-day retries refuse to delete an already-published release', () => {
  assert.match(workflow, /A published \$TAG already exists\. Refusing to replace/);
  assert.doesNotMatch(workflow, /gh release delete "\$TAG" --yes/);
});

test('release rollback is the final step and runs after any earlier failure', () => {
  const rollback = workflow.indexOf('- name: Un-publish the release if any release job step failed');
  assert.ok(rollback > workflow.indexOf('- name: Summary'));
  assert.equal(workflow.slice(rollback).match(/\n\s+- name:/g), null);
  assert.match(workflow.slice(rollback), /if: failure\(\) && steps\.publish-release\.outputs\.created == 'true'/);
  assert.match(workflow, /<!-- osm-workflow-run:\$\{\{ github\.run_id \}\} -->/);
  assert.match(failureWorkflow, /MARKER="<!-- osm-workflow-run:\$RUN_ID -->"/);
  assert.match(failureWorkflow, /contains\(\$marker\)/);
  assert.match(failureWorkflow, /gh release edit "\$TAG" --draft=true/);
  assert.match(failureWorkflow, /ROLLBACK_STATUS="FAILED to demote/);
  assert.match(failureWorkflow, /Release state is unverified\. Inspect releases immediately/);
  assert.match(failureWorkflow, /RELEASE_GUIDANCE="The previous complete map\/routing release remains live\."/);
  assert.doesNotMatch(failureWorkflow, /\$ROLLBACK_STATUS[\s\S]{0,200}\n\s+The previous complete map\/routing release remains live/);
});

test('finished regions are kept at least 5 days, so a failed month can be finished by re-running only the failed regions', () => {
  // With a 1-day keep, a failure noticed after a weekend (a month can start on a Friday, so over a weekend and into Monday) left nothing to reuse: the release job's completeness
  // gate refused, and only a full fresh run could publish. Both extract uploads (region and search) must keep.
  const keeps = [...extractAction.matchAll(/retention-days:\s*(\d+)/g)].map((m) => Number(m[1]));
  assert.equal(keeps.length, 2, 'expected exactly the region upload and the search upload to set retention-days');
  for (const days of keeps) assert.ok(days >= 5, `an extract upload keeps artifacts ${days} day(s); need at least 5`);
});

test('both extract uploads replace their own earlier copy, so re-running only the failed jobs cannot hit "artifact already exists"', () => {
  // upload-artifact v4 fails when the name exists in the run; a re-run of one region's job is the same run, same name.
  // overwrite: true deletes only that name first and does not fail when it is absent.
  const steps = extractAction.split(/\n\s+- name: /).filter((st) => st.includes('uses: actions/upload-artifact@v4'));
  assert.equal(steps.length, 2, 'expected the region upload and the search upload');
  for (const st of steps) assert.match(st, /\n\s+overwrite: true\n/, `no overwrite: true on "${st.split('\n')[0]}"`);
});

// ── retry passes for regions the map source refused (2026-12-01: 22 of 232 refused, nothing published) ──────────────
const job = (name) => {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `no job ${name}`);
  const next = workflow.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
  return workflow.slice(start, next < 0 ? undefined : start + 1 + next);
};

test('a refused region gets exactly two more passes, each later than the last and only two at a time', () => {
  const retryJobs = [...workflow.matchAll(/\n  (retry-\d+):\n/g)].map((m) => m[1]);
  assert.deepEqual(retryJobs, ['retry-1', 'retry-2'], 'the number of passes is bounded at two');
  assert.match(job('retry-1'), /needs: \[get-regions, extract, missing-1\]/);
  assert.match(job('missing-2'), /needs: \[get-regions, retry-1\]/);
  assert.match(job('retry-2'), /needs: \[get-regions, missing-2\]/);
  for (const name of ['missing-1', 'missing-2']) {
    assert.match(job(name), /if: steps\.gap\.outputs\.count != '0'\n\s+run: sleep \d{4}/, `${name} must pause before its pass, only when something is missing`);
  }
  for (const name of ['retry-1', 'retry-2']) {
    assert.match(job(name), /max-parallel: 2\b/);
    assert.match(job(name), /fail-fast: false/);
    assert.doesNotMatch(job(name), new RegExp(`needs:[^\\n]*${name}`), `${name} must not wait on itself`);
  }
});

test('only the last pass fails the run, and a single-region test run never retries', () => {
  assert.match(job('extract'), /continue-on-error: \$\{\{ inputs\.single_region == '' \}\}/);
  assert.match(job('retry-1'), /continue-on-error: true/);
  assert.doesNotMatch(job('retry-2'), /continue-on-error/);
  for (const name of ['missing-1', 'missing-2']) assert.match(job(name), /inputs\.single_region == ''/);
});

test('the release waits for the last pass and still refuses an incomplete set', () => {
  assert.match(job('release'), /needs: \[get-regions, extract, retry-2\]/);
  // Cancelling the run during a pause or a retry pass must not publish: extract already reads success then, and always() would run the release.
  assert.match(job('release'), /if: \$\{\{ !cancelled\(\) && needs\.get-regions\.result == 'success' && inputs\.single_region == '' \}\}/);
  assert.doesNotMatch(job('release'), /\n    if: [^\n]*always\(\)/);
  assert.match(workflow, /REFUSING TO PUBLISH — \$\(echo "\$MISSING" \| wc -l\) region\(s\) missing from the release payload/);
});

test('every pass runs the same shared extract steps, not a copy', () => {
  for (const name of ['extract', 'retry-1', 'retry-2']) assert.match(job(name), /uses: \.\/\.github\/actions\/extract-region/);
  assert.doesNotMatch(workflow, /npm run extract-single/);
});

test('both gap listings use the retrying lister, which skips expired results', () => {
  for (const name of ['missing-1', 'missing-2']) assert.match(job(name), /bash scripts\/list-run-artifacts\.sh > \/tmp\/names\.txt/);
  assert.doesNotMatch(workflow, /gh api --paginate/);
  const lister = readFileSync(fileURLToPath(new URL('./list-run-artifacts.sh', import.meta.url)), 'utf8');
  assert.match(lister, /select\(\.expired \| not\)/);
});

test('a pass skips a region whose result already exists, so re-running failed jobs does not download finished regions again', () => {
  const steps = extractAction.split(/\n    - /).slice(1);
  const have = steps.findIndex((st) => /id: have\b/.test(st));
  assert.equal(have, 0, 'the existing-result check must be the first step');
  assert.match(steps[0], /list-run-artifacts\.sh/);
  for (const st of steps.slice(1)) assert.match(st, /if: [^\n]*steps\.have\.outputs\.done != 'true'/, `not skipped when done: "${st.split('\n')[0]}"`);
});

test('the shared extract steps carry plain operational comments only', () => {
  const comments = extractAction.split('\n').filter((l) => l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(comments, /house number|curve|speed.limit|highway|bridge|the app|BUG-\d|\d %|downloads? (it|them)/i);
});

test('the failure alert names last-pass and release failures before first-pass legs a later pass rescued', () => {
  const expr = /FAILED_JOBS=\$\(jq -r '([^']+)' <<<"\$JOBS_JSON"\)/.exec(failureWorkflow)[1];
  const leg = (name) => ({ name, conclusion: 'failure' });
  const jobs = [{ jobs: [...Array.from({ length: 9 }, (_, i) => leg(`extract (r${i})`)), leg('retry-1 (x)'), leg('retry-2 (y)'), leg('release')] }];
  const r = spawnSync('jq', ['-r', expr], { input: JSON.stringify(jobs), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const first = r.stdout.trim().split(', ');
  assert.deepEqual(first.slice(0, 2), ['retry-2 (y)', 'release']);
  assert.equal(first.length, 8);
});
