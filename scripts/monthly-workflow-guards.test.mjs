/**
 * PURPOSE: Keep the BUG-819 upstream-pressure and owner-notification workflow contract executable.
 * RESPONSIBILITY: Detect YAML edits that restore unsafe concurrency or silent terminal failures.
 * DEPENDENCIES: osm-extract.yml as plain text.
 * CONSUMERS: npm test and Scripts Tests GitHub workflow.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Public-text guard. This repository is public, so the phrases that must not come back are kept here only as SHA-256
// hashes of their lowercase words; a window of one to three words of the file is hashed the same way and compared.
const STRICT = [
  'ac160e5af160bfd27b37ffdeec334eddd076f88b0d33ea3b13f320fae4c7c368', '4befc60b60ee2c521c24cc80be72fa9bb9f4fe1d15c6e3a329606b7c635c6cc7',
  'e66d4a9cc2da4a3a842e2990e6c4e2918f1c593cd7443bd87d9162af1af65849', 'f07b19a19c550d0ff4d97d55d0b00a04c03b1d1071023de845ba396c1d4e2be6',
  '8877b0ec783a1f13373ea5b95ac21856b16fbdea5b78fa67899a1490fc4be0fb', '109a55db1967c757e49c35a4f28d32764f6b71a58002fcd6691e68540a9db887',
  '4551d9328ec1a875572c0f105404287dc08cd6151f920607f8529aab9fec0491',
];
const COMMENT_ONLY = [
  '80c1018a4c8f1d7fe7502bb5936f986b4cbe43cfe7e4dca7967aefb370518007', 'c15afa07b21146e7659501ca64a487571d6e92581248218e4466af7bfcf0d950',
  '5fa896b2fbacdfc6676d6e4f53028a9cc4b215ba7bfa9f341a4b5029e97d711f', '17f29b073143d8cd97b5bbe492bdeffec1c5fee55cc1fe2112c8b9335f8b6121',
  'ecf6410c21e70b6249f59badba275ed326c3043ff2a39f08b88373ead8932dbc',
];
const SHARE = 'c3bc45ac352fe43ff8f0a1cc26d6cc29f71f536dc417906f8513ea44ed4bb161';
function forbiddenWordsIn(text, hashes) {
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const found = new Set();
  for (let i = 0; i < words.length; i += 1) {
    for (let n = 1; n <= 3 && i + n <= words.length; n += 1) {
      const digest = createHash('sha256').update(words.slice(i, i + n).join(' ')).digest('hex');
      if (hashes.includes(digest)) found.add(digest.slice(0, 8));
    }
  }
  return [...found];
}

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
  assert.match(testWorkflow, /name: Test OSM Telegram Notification/);
  assert.doesNotMatch(testWorkflow, /extract|release/);
});

test('independent terminal monitor covers every non-success conclusion', () => {
  assert.match(failureWorkflow, /workflows: \["Monthly OSM Data Extraction", "Chain Valhalla Tiles After Monthly Extract", "Valhalla Graph Tiles \(Smoke\)", "Verify Latest Release Manifest"\]/);
  assert.match(failureWorkflow, /types: \[completed\]/);
  assert.match(failureWorkflow, /conclusion != 'success'/);
  assert.match(failureWorkflow, /actions: read/);
  assert.match(failureWorkflow, /contents: write/);
  assert.match(failureWorkflow, /actions\/runs\/\$RUN_ID\/jobs/);
  assert.match(failureWorkflow, /TELEGRAM_BOT_TOKEN: \$\{\{ secrets\.TELEGRAM_BOT_TOKEN \}\}/);
  assert.match(failureWorkflow, /TELEGRAM_CHAT_ID: \$\{\{ secrets\.TELEGRAM_CHAT_ID \}\}/);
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
  for (const st of steps) assert.match(st, /\n\s+overwrite: true(\n|$)/, `no overwrite: true on "${st.split('\n')[0]}"`);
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
  assert.match(job('missing-2'), /needs: \[get-regions, missing-1, retry-1\]/);
  assert.match(job('retry-2'), /needs: \[get-regions, missing-2\]/);
  for (const name of ['missing-1', 'missing-2']) {
    assert.match(job(name), /if: steps\.gap\.outputs\.count != '' && steps\.gap\.outputs\.count != '0'\n\s+run: sleep \d{4}/, `${name} must pause before its pass, only when something is missing`);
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
  // Publishing inside a run that ends failed is always undone by the failure alert, and prunes an older release for nothing.
  assert.match(job('release'), /if: \$\{\{ !cancelled\(\) && needs\.get-regions\.result == 'success' && \(needs\.retry-2\.result == 'success' \|\| needs\.retry-2\.result == 'skipped'\) && inputs\.single_region == '' \}\}/);
  assert.doesNotMatch(job('release'), /\n    if: [^\n]*always\(\)/);
  assert.match(workflow, /REFUSING TO PUBLISH — \$\(echo "\$MISSING" \| wc -l\) region\(s\) missing from the release payload/);
});

test('every pass runs the same shared extract steps, not a copy', () => {
  for (const name of ['extract', 'retry-1', 'retry-2']) assert.match(job(name), /uses: \.\/\.github\/actions\/extract-region/);
  assert.doesNotMatch(workflow, /npm run extract-single/);
});

test('both gap listings use the retrying lister, which skips expired results', () => {
  for (const name of ['missing-1', 'missing-2']) assert.match(job(name), /bash scripts\/list-missing-regions\.sh/);
  assert.match(readFileSync(fileURLToPath(new URL('./list-missing-regions.sh', import.meta.url)), 'utf8'), /list-run-artifacts\.sh/);
  assert.doesNotMatch(workflow, /gh api --paginate/);
  const lister = readFileSync(fileURLToPath(new URL('./list-run-artifacts.sh', import.meta.url)), 'utf8');
  assert.match(lister, /select\(\.expired \| not\)/);
});

test('a pass skips a region whose result already exists, so re-running failed jobs does not download finished regions again', () => {
  const steps = extractAction.split(/\n    - /).slice(1);
  const have = steps.findIndex((st) => /id: have\b/.test(st));
  assert.equal(have, 0, 'the existing-result check must be the first step');
  assert.match(steps[0], /list-run-artifacts\.sh/);
  // The last step reports a failed forced redo, so it runs on failure; all others are skipped for a finished region.
  for (const st of steps.slice(1).filter((x) => !x.startsWith('name: Say so if a forced redo failed'))) assert.match(st, /if: [^\n]*steps\.have\.outputs\.done != 'true'/, `not skipped when done: "${st.split('\n')[0]}"`);
});

test('the shared extract steps carry plain operational comments only', () => {
  const comments = extractAction.split('\n').filter((l) => l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(comments, /BUG-\d|\d %|downloads? (it|them)/i);
  assert.deepEqual(forbiddenWordsIn(comments, [...STRICT, ...COMMENT_ONLY]), []);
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

test('a gap listing that cannot be made never fails the run, and a failed or empty one starts no retry', () => {
  for (const name of ['missing-1', 'missing-2']) {
    assert.match(job(name), /continue-on-error: true/);
    assert.match(job(name), /ARTIFACT_LIST_TRIES: 6\b/);
    assert.match(job(name), /ARTIFACT_LIST_PAUSE: 60\b/);
    assert.match(job(name), /bash scripts\/list-missing-regions\.sh/);
  }
  // A job that is allowed to fail may read as failure or success to later jobs, with outputs unset: only a real count starts a pass.
  assert.match(job('retry-1'), /needs\.missing-1\.outputs\.count != '' && needs\.missing-1\.outputs\.count != '0'/);
  assert.match(job('retry-2'), /needs\.missing-2\.outputs\.count != '' && needs\.missing-2\.outputs\.count != '0'/);
  assert.match(job('missing-1'), /if: steps\.gap\.outputs\.count != '' && steps\.gap\.outputs\.count != '0'/);
});

test('the optional search file upload may fail without failing the job whose main result is already uploaded', () => {
  const st = extractAction.split(/\n    - /).find((x) => x.startsWith('name: Upload offline search artifact'));
  assert.match(st, /\n\s+continue-on-error: true/);
});

test('the three pass jobs carry the read permission the results listing uses', () => {
  for (const name of ['extract', 'retry-1', 'retry-2']) assert.match(job(name), /permissions: \{ contents: read, actions: read \}/);
});

test('a region with a bad result can be forced to be redone, and the way is written down in the workflow', () => {
  assert.match(workflow, /force_regions:\n\s+description:/);
  for (const name of ['extract', 'retry-1', 'retry-2']) assert.match(job(name), /force-regions: \$\{\{ format\(/);
  assert.match(workflow, /FORCE_REDO_REGIONS/);
  assert.match(workflow, /gh api -X DELETE repos\/OWNER\/REPO\/actions\/artifacts\/ID/);
});

function runSkipStep(region, { force = '', listed = ['aa'] } = {}) {
  const have = extractAction.split(/\n    - /).find((x) => /id: have\b/.test(x));
  const body = /run: \|\n([\s\S]*?)\n\s+shell: bash/.exec(have)[1].replace(/^ {8}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'skip-step-'));
  try {
    writeFileSync(join(dir, 'names.txt'), listed.join('\n') + '\n');
    writeFileSync(join(dir, 'lister.sh'), `cat '${join(dir, 'names.txt')}'\n`);
    const out = join(dir, 'out');
    writeFileSync(out, '');
    // The runner runs a step as `bash -eo pipefail`; so does this.
    const r = spawnSync('bash', ['-eo', 'pipefail', '-c', body.replace('scripts/list-run-artifacts.sh', join(dir, 'lister.sh'))], {
      encoding: 'utf8', env: { PATH: process.env.PATH, REGION: region, FORCE_REGIONS: force, GITHUB_OUTPUT: out },
    });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(out, 'utf8').trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('the existing-result skip leaves a finished region alone unless it is named to be redone', () => {
  assert.equal(runSkipStep('aa'), 'done=true');
  assert.equal(runSkipStep('bb'), '', 'a region with no result is simply done');
  assert.equal(runSkipStep('aa', { force: 'zz, aa' }), 'forced=true');
  assert.equal(runSkipStep('aa', { force: 'zz,a' }), 'done=true', 'a region id is matched whole');
});

test('public text in the moved and touched lines names only data types and operations', () => {
  assert.deepEqual(forbiddenWordsIn(workflow, STRICT), []);
  assert.deepEqual(forbiddenWordsIn(extractAction, [...STRICT, SHARE]), []);
  assert.match(workflow, /Road ways \(/);
  assert.match(workflow, /OpenStreetMap/);
});

test('tabs, carriage returns and new lines separate the names in the force list', () => {
  for (const force of ['zz\taa', 'zz\r\naa\r', 'aa\t', 'zz\naa']) assert.equal(runSkipStep('aa', { force }), 'forced=true', JSON.stringify(force));
});

test('a finished region is recognised even when its name is first in a long list (no pipe left to break under pipefail)', () => {
  const listed = ['aa', ...Array.from({ length: 60000 }, (_, i) => `region-number-${i}`)];
  for (let i = 0; i < 5; i += 1) assert.equal(runSkipStep('aa', { listed }), 'done=true');
});

test('the dispatch force list and the repository variable are joined, not chosen between', () => {
  for (const name of ['extract', 'retry-1', 'retry-2']) {
    assert.match(job(name), /force-regions: \$\{\{ format\('\{0\} \{1\}', inputs\.force_regions, vars\.FORCE_REDO_REGIONS\) \}\}/);
    assert.doesNotMatch(job(name), /inputs\.force_regions \|\| vars/);
  }
});

test('a forced redo that fails says so loudly in the job summary', () => {
  const st = extractAction.split(/\n    - /).find((x) => x.startsWith('name: Say so if a forced redo failed'));
  assert.ok(st, 'no step that reports a failed forced redo');
  assert.match(st, /if: failure\(\) && steps\.have\.outputs\.forced == 'true'/);
  const body = /run: \|\n([\s\S]*?)\n\s+shell: bash/.exec(st)[1].replace(/^ {8}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'forced-fail-'));
  try {
    const summary = join(dir, 'summary');
    writeFileSync(summary, '');
    const r = spawnSync('bash', ['-eo', 'pipefail', '-c', body], { encoding: 'utf8', env: { PATH: process.env.PATH, REGION: 'aa', GITHUB_STEP_SUMMARY: summary } });
    assert.equal(r.status, 0, r.stderr);
    const text = readFileSync(summary, 'utf8');
    assert.match(text, /FORCED REDO FAILED/);
    assert.match(text, /aa/);
    assert.match(text, /old result is still there/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a last pass stopped by the job time limit blocks the release like a failure, and a clean month skips the second gap check', () => {
  assert.doesNotMatch(job('release'), /needs\.retry-2\.result != 'failure'/);
  assert.match(job('missing-2'), /needs: \[get-regions, missing-1, retry-1\]/);
  assert.match(job('missing-2'), /if: \$\{\{ !cancelled\(\) && needs\.get-regions\.result == 'success' && needs\.missing-1\.outputs\.count != '0' && inputs\.single_region == '' \}\}/);
});

// ---- Failure messages go to the owner's Telegram bot, never to Discord ---------------------------------------------

test('no workflow or test workflow posts to Discord any more', () => {
  for (const text of [failureWorkflow, testWorkflow]) {
    assert.doesNotMatch(text, /discord|OPS_SUPABASE|ops-discord/i);
    assert.match(text, /api\.telegram\.org\/bot%s\/sendMessage/);
  }
});

function runSend(text, mode) {
  const at = text.indexOf('REPLY=$(mktemp)');
  assert.ok(at >= 0, 'send block not found');
  const block = text.slice(at).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'telegram-send-'));
  try {
    writeFileSync(join(dir, 'curl'), `#!/bin/bash
echo "$@" > "${dir}/args"; cat > "${dir}/stdin"
while [ $# -gt 0 ]; do [ "$1" = "--output" ] && out="$2"; shift; done
case "$FAKE_MODE" in
  ok) echo '{"ok":true}' > "$out";;
  notok) echo '{"ok":false,"description":"SECRET-REPLY-BODY"}' > "$out";;
  http) echo 'SECRET-REPLY-BODY' > "$out"; echo "curl: (22) The requested URL returned error: 401" >&2; exit 22;;
esac
`);
    chmodSync(join(dir, 'curl'), 0o755);
    const r = spawnSync('bash', ['-eo', 'pipefail', '-c', block], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, FAKE_MODE: mode, TELEGRAM_BOT_TOKEN: 'TOKEN-1234:abcd', TELEGRAM_CHAT_ID: '99887766', CONTENT: 'run failed: https://example.invalid/run/1' },
    });
    return { ...r, args: readFileSync(join(dir, 'args'), 'utf8'), stdin: readFileSync(join(dir, 'stdin'), 'utf8') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('the Telegram call keeps the token off every command line and out of every log, and fails loudly without echoing the reply', () => {
  for (const [name, text] of [['notifier', failureWorkflow], ['manual test', testWorkflow]]) {
    const ok = runSend(text, 'ok');
    assert.equal(ok.status, 0, `${name}: ${ok.stderr}`);
    assert.ok(!ok.args.includes('TOKEN-1234'), `${name}: the token is on the command line`);
    assert.match(ok.stdin, /url = "https:\/\/api\.telegram\.org\/botTOKEN-1234:abcd\/sendMessage"/);
    assert.match(ok.args, /--fail-with-body/);
    assert.match(ok.args, /-sS|--silent --show-error/);
    assert.match(ok.args, /chat_id=99887766/);
    assert.match(ok.args, /text=run failed/);
    for (const mode of ['notok', 'http']) {
      const bad = runSend(text, mode);
      assert.notEqual(bad.status, 0, `${name} ${mode}`);
      const logged = bad.stdout + bad.stderr;
      assert.ok(!/TOKEN-1234|99887766|SECRET-REPLY-BODY/.test(logged), `${name} ${mode}: printed ${logged}`);
    }
  }
  for (const text of [failureWorkflow, testWorkflow]) assert.doesNotMatch(text, /set -x|-o xtrace/);
});
