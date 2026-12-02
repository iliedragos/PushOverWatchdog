'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const scripts = path.resolve(__dirname, '../.github/scripts');
const main = 'a'.repeat(40);
const heads = ['b', 'c', 'd', 'e'].map(c => c.repeat(40));
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freshness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  assert.ifError(result.error);
  return result;
}

test('PR check accepts current and ahead heads, rejects behind and diverged heads', t => {
  const cwd = temp(t);
  const git = (...args) => {
    const r = run('git', args, { cwd });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'main');
  const current = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', current);
  const check = () => run('bash', [path.join(scripts, 'branch-up-to-date.sh')], { cwd }).status;
  assert.equal(check(), 0);
  git('commit', '--allow-empty', '-qm', 'ahead');
  assert.equal(check(), 0);
  git('checkout', '-q', '--detach', base);
  assert.equal(check(), 1);
  git('commit', '--allow-empty', '-qm', 'diverged');
  assert.equal(check(), 1);
});

// Fake gh with recorded calls and deterministic API responses; no network or credentials.
const fakeGh = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const fixture = JSON.parse(process.env.FIXTURE);
const log = process.env.CALL_LOG;
const previous = fs.readFileSync(log, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse);
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const endpoint = args.find(arg => arg.startsWith('repos/'));
if (endpoint.endsWith('/commits/main')) {
  const count = previous.filter(call => call.some(arg => arg.endsWith('/commits/main'))).length;
  const value = fixture.mainResponses?.[count] ?? fixture.main;
  if (value === 'error') process.exit(1);
  console.log(value);
} else if (endpoint.includes('/pulls?')) {
  console.log(fixture.heads.join('\\n'));
} else if (endpoint.includes('/pulls/')) {
  console.log(fixture.prHead ?? '');
} else if (endpoint.includes('/compare/')) {
  const value = fixture.states[endpoint.split('...')[1]];
  if (!value || value === 'error') process.exit(1);
  console.log(value);
} else if (endpoint.includes('/statuses/')) {
  if (fixture.postFailure === endpoint.split('/').pop()) process.exit(1);
} else process.exit(2);
`;
function sweep(t, overrides = {}, prNumber = '') {
  const cwd = temp(t);
  const log = path.join(cwd, 'calls');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(cwd, 'gh'), fakeGh, { mode: 0o700 });
  const fixture = { main, heads, states: Object.fromEntries(heads.map((h, i) => [h, ['behind', 'diverged', 'ahead', 'identical'][i]])), ...overrides };
  const result = run('bash', [path.join(scripts, 'main-freshness.sh')], {
    cwd, env: { ...process.env, PATH: cwd + path.delimiter + process.env.PATH, REPO: 'fixture/repo', MAIN_SHA: main, PR_NUMBER: prNumber, FIXTURE: JSON.stringify(fixture), CALL_LOG: log },
  });
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const posts = calls.filter(args => args.includes('POST')).map(args => [args.find(a => a.includes('/statuses/')).split('/').pop(), args.find(a => a.startsWith('state=')), args.find(a => a.startsWith('context='))]);
  return { ...result, calls, posts };
}
const status = (head, state) => [head, 'state=' + state, 'context=main-freshness'];

test('push sweep maps every comparison state and never posts required check context', t => {
  const r = sweep(t);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.posts, heads.map((h, i) => status(h, i < 2 ? 'failure' : 'success')));
});
test('PR event refreshes only the current open PR head', t => {
  const r = sweep(t, { prHead: heads[2] }, '7');
  assert.equal(r.status, 0);
  assert.deepEqual(r.posts, [status(heads[2], 'success')]);
  assert.ok(r.calls[0].includes('repos/fixture/repo/pulls/7'));
});
test('closed or retargeted PR produces no status', t => {
  const r = sweep(t, {}, '7');
  assert.equal(r.status, 0);
  assert.deepEqual(r.posts, []);
});
test('comparison failure does not stop other heads and fails the run', t => {
  const r = sweep(t, { states: { [heads[0]]: 'error', [heads[1]]: 'ahead', [heads[2]]: 'unknown', [heads[3]]: 'identical' } });
  assert.equal(r.status, 1);
  assert.deepEqual(r.posts, [status(heads[1], 'success'), status(heads[3], 'success')]);
});
test('status write failure does not stop other heads and fails the run', t => {
  const r = sweep(t, { postFailure: heads[0] });
  assert.equal(r.status, 1);
  assert.equal(r.posts.length, 4);
});
test('main advances before next comparison', t => {
  const r = sweep(t, { mainResponses: [main, main, heads[0]] });
  assert.equal(r.status, 0);
  assert.deepEqual(r.posts, [status(heads[0], 'failure')]);
});
test('main advances during comparison: do not publish stale result', t => {
  const r = sweep(t, { mainResponses: [main, heads[0]] });
  assert.equal(r.status, 0);
  assert.deepEqual(r.posts, []);
});
test('main lookup error fails visibly without publishing', t => {
  const r = sweep(t, { mainResponses: ['error'] });
  assert.equal(r.status, 1);
  assert.deepEqual(r.posts, []);
});
test('invalid head fails visibly without posting malformed status', t => {
  const r = sweep(t, { heads: ['bad', heads[2]] });
  assert.equal(r.status, 1);
  assert.deepEqual(r.posts, [status(heads[2], 'success')]);
});
