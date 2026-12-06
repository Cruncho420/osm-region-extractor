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

// ---- Repairs from review round 1 -------------------------------------------------------------------------------

import { gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';

const runTsx = (args) => new Promise((resolve) => {
  const child = spawn('npx', ['tsx', 'verify-release.ts', ...args], { cwd: SCRIPTS });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (status) => resolve({ status, out }));
});

test('a file asked for in the re-test but not checked counts as failed (no green by omission)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-omit-'));
  try {
    const gz = gzipSync('hello');
    writeFileSync(join(dir, 'aa-one.sqlite.gz'), gz);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '1', regions: { 'aa-one': { sqliteSize: gz.length } } }));
    writeFileSync(join(dir, 'only.txt'), 'aa-one\ngone-region\n');
    const r = await runTsx(['--dir', dir, '--only', join(dir, 'only.txt'), '--failed-out', join(dir, 'failed.txt')]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /gone-region/);
    assert.deepEqual(readFileSync(join(dir, 'failed.txt'), 'utf8').trim().split('\n'), ['gone-region']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A release whose asset is intact gzip but whose size disagrees with the manifest; the size lookup (HEAD) hangs up.
async function withRelease(headBroken, fn) {
  const gz = gzipSync('hello');
  const server = createServer((req, res) => {
    if (req.url.endsWith('manifest.json')) {
      res.end(JSON.stringify({ version: '1', regions: { 'aa-one': { sqliteSize: gz.length + 5 } } }));
    } else if (req.method === 'HEAD' && headBroken) {
      req.socket.destroy();
    } else {
      res.setHeader('content-length', gz.length);
      res.end(req.method === 'HEAD' ? undefined : gz);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/manifest.json`);
  } finally {
    server.close();
  }
}

test('in the re-test, a size lookup that errors on a previously failed file is a failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-head-'));
  try {
    writeFileSync(join(dir, 'only.txt'), 'aa-one\n');
    const retest = await withRelease(true, (url) => runTsx(['--manifest-url', url, '--only', join(dir, 'only.txt')]));
    assert.equal(retest.status, 1, retest.out);
    assert.match(retest.out, /size lookup failed/);
    // The first pass keeps its old tolerance (a flaky lookup alone never goes red): the stream test is its gate.
    const first = await withRelease(true, (url) => runTsx(['--manifest-url', url]));
    assert.equal(first.status, 0, first.out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('in the re-test, a wrong size is still a failure when the lookup works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-size-'));
  try {
    writeFileSync(join(dir, 'only.txt'), 'aa-one\n');
    const r = await withRelease(false, (url) => runTsx(['--manifest-url', url, '--only', join(dir, 'only.txt')]));
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /SIZE_MISMATCH/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- The workflow step, run for real with a stand-in npm -------------------------------------------------------

/** The `run:` text of one named step, dedented the way GitHub hands it to bash. */
function stepRun(text, stepName) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.includes(`- name: ${stepName}`));
  assert.ok(at >= 0, `step "${stepName}" not found`);
  const runAt = lines.findIndex((l, i) => i > at && /^\s+run: \|\s*$/.test(l));
  const indent = /^(\s*)/.exec(lines[runAt + 1])[1].length;
  const body = [];
  for (let i = runAt + 1; i < lines.length && (lines[i].trim() === '' || /^\s*/.exec(lines[i])[0].length >= indent); i++) body.push(lines[i].slice(indent));
  return body.join('\n');
}
const CHECK_STEP = 'Decompress-test every region in the latest release';
const CLASSIFY_STEP = 'Classify the failure';

/** Run the daily-check step with a stand-in npm: `plan` = exit code per call; `lists` = calls that leave a failed list. */
function runCheckStep({ plan, lists = [], retestLists = [], classify = false, url = 'https://example.invalid/manifest.json' }) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-step-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), [
      '#!/bin/bash',
      'n=$(($(cat "$STUB_DIR/calls" 2>/dev/null || echo 0)+1)); echo $n > "$STUB_DIR/calls"',
      'printf "%s\\n" "$@" > "$STUB_DIR/args.$n"',
      'case "$n" in ' + lists.map((n) => `${n}) echo aa-one > failed.txt;; `).join('') + retestLists.map((n) => `${n}) echo aa-one > failed-retest.txt;; `).join('') + 'esac',
      `exit $(echo "${plan.join(' ')}" | cut -d' ' -f$n)`,
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(bin, 'sleep'), '#!/bin/bash\necho "$@" >> "$STUB_DIR/slept"\n', { mode: 0o755 });
    const work = join(dir, 'work');
    mkdirSync(work);
    const r = spawnSync('bash', ['-e', '-c', stepRun(verify, CHECK_STEP)], {
      cwd: work, encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, STUB_DIR: dir, MANIFEST_URL: url, HOME: process.env.HOME },
    });
    // The classify step reads what the check step left behind, in the same folder, as GitHub would run it next.
    let twice = null;
    if (classify) {
      const out = join(dir, 'github-output');
      writeFileSync(out, '');
      const c = spawnSync('bash', ['-e', '-c', stepRun(verify, CLASSIFY_STEP)], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: out } });
      assert.equal(c.status, 0, c.stderr);
      twice = /^twice=yes$/m.test(readFileSync(out, 'utf8'));
    }
    const calls = existsSync(join(dir, 'calls')) ? Number(readFileSync(join(dir, 'calls'), 'utf8')) : 0;
    const slept = existsSync(join(dir, 'slept')) ? readFileSync(join(dir, 'slept'), 'utf8').trim() : '';
    const arg = (n) => (existsSync(join(dir, `args.${n}`)) ? readFileSync(join(dir, `args.${n}`), 'utf8') : '');
    const args = { 1: arg(1), 2: arg(2) };
    return { status: r.status, calls, slept, twice, arg: (n) => args[n] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('step: a clean first pass is green and never waits or re-tests', () => {
  const r = runCheckStep({ plan: [0] });
  assert.deepEqual([r.status, r.calls, r.slept], [0, 1, '']); // fails without "&& exit 0"
});

test('step: a first pass that fails (npm exit non-zero) is not hidden by the log pipe', () => {
  const r = runCheckStep({ plan: [1, 1], lists: [1] });
  assert.equal(r.status, 1); // fails without "set -o pipefail"
  assert.equal(r.calls, 2);
});

test('step: a crash with no failed-file list stays red at once, without waiting or re-testing', () => {
  const r = runCheckStep({ plan: [1, 0] });
  assert.deepEqual([r.status, r.calls, r.slept], [1, 1, '']); // fails without "test -s failed.txt || exit 1"
});

test('step: failed first, clean after the wait, is green; the wait is 10 minutes and only the list is re-tested', () => {
  const r = runCheckStep({ plan: [1, 0], lists: [1] });
  assert.deepEqual([r.status, r.calls, r.slept], [0, 2, '600']);
  assert.match(r.arg(2), /--only\nfailed\.txt/);
});

test('step: the manifest address is passed as data, never spliced into the shell text', () => {
  assert.doesNotMatch(stepRun(verify, CHECK_STEP), /\$\{\{/);
  const evil = 'https://x.invalid/a"; touch PWNED; echo "';
  const r = runCheckStep({ plan: [0], url: evil });
  assert.equal(r.status, 0);
  assert.ok(r.arg(1).split('\n').includes(evil), 'npm did not receive the address verbatim');
});

test('step: the manifest address is bound through env from the manual input, with the latest release as the default', () => {
  const at = verify.indexOf(`- name: ${CHECK_STEP}`);
  const env = /\n\s+env:\n(?:\s+#[^\n]*\n)*\s+MANIFEST_URL: (\$\{\{[^\n]*\}\})/.exec(verify.slice(at, verify.indexOf('run: |', at)));
  assert.ok(env, 'the check step no longer binds MANIFEST_URL through env');
  assert.match(env[1], /inputs\.manifest_url/);
  assert.match(env[1], /releases\/latest\/download\/manifest\.json/);
});

// ---- The "failed twice" wording is earned by the re-test itself ---------------------------------------------------

test('classify: "failed twice" needs the re-test to name a failed file of its own', () => {
  // Both passes list a file: it failed twice.
  const both = runCheckStep({ plan: [1, 1], lists: [1], retestLists: [2], classify: true });
  assert.deepEqual([both.status, both.twice], [1, true]);
  assert.match(both.arg(2), /--failed-out\nfailed-retest\.txt/);
  // The first pass listed a file but the re-test died without a verdict (no files to check, npm will not start, killed).
  const died = runCheckStep({ plan: [1, 1], lists: [1], classify: true });
  assert.deepEqual([died.status, died.twice], [1, false]);
});

test('classify: the marker step runs only after a failure that classify marked', () => {
  assert.match(verify, /name: Classify the failure\n\s+id: why\n\s+if: failure\(\)\n/);
  assert.match(verify, /name: Record that a file failed twice\n\s+if: failure\(\) && steps\.why\.outputs\.twice == 'yes'\n/);
});

// ---- Daily-check notice wording ----------------------------------------------------------------------------------

const TWICE_STEP = 'Record that a file failed twice';
function guidance(conclusion, steps) {
  const block = /(if \[ "\$WORKFLOW_NAME" = "Verify Latest Release Manifest" \]; then[\s\S]*?\n {10}fi\n)/.exec(notify)[1];
  const jobs = JSON.stringify([{ jobs: [{ steps }] }]);
  const r = spawnSync('bash', ['-c', `${block}\necho "$RELEASE_GUIDANCE"`], {
    encoding: 'utf8', env: { PATH: process.env.PATH, WORKFLOW_NAME: 'Verify Latest Release Manifest', RUN_CONCLUSION: conclusion, JOBS_JSON: jobs, RELEASE_GUIDANCE: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('notice: "failed twice, 10 minutes apart" is said only when the run recorded exactly that', () => {
  const marked = [{ name: TWICE_STEP, conclusion: 'success' }];
  assert.match(guidance('failure', marked), /failed .*twice, 10 minutes apart/);
  for (const [conclusion, steps] of [['failure', []], ['failure', [{ name: TWICE_STEP, conclusion: 'skipped' }]], ['cancelled', marked], ['timed_out', marked]]) {
    assert.doesNotMatch(guidance(conclusion, steps), /twice/, `${conclusion} ${JSON.stringify(steps)}`);
  }
  assert.match(guidance('cancelled', []), /cancelled/);
  assert.match(guidance('timed_out', []), /time/);
  assert.match(guidance('failure', []), /could not finish/);
  assert.ok(verify.includes(`- name: ${TWICE_STEP}`), 'the daily check no longer records the marker the notice reads');
});

test('notice: no failure path of the Telegram call can print the token, the chat or the reply', () => {
  // The daily notifier and the manual delivery test make the same call.
  for (const [name, text] of [['notify-osm-failure.yml', notify], ['test-osm-notification.yml', wf('test-osm-notification.yml')]]) {
    const at = text.indexOf('REPLY=$(mktemp)');
    assert.ok(at >= 0, `${name}: Telegram call not found`);
    const call = text.slice(at);
    assert.match(call, /--config -/, name); // the address (which holds the token) reaches curl on stdin, not as an argument
    assert.match(call, /--fail-with-body/, name);
    assert.match(call, /--output "\$REPLY"/, name);
    assert.doesNotMatch(call, /echo[^\n]*\$REPLY|cat "\$REPLY"/, name); // only the quiet check of the reply may read it
    assert.doesNotMatch(call, /::error::[^\n]*\$(REPLY|TELEGRAM)/, name);
  }
});
