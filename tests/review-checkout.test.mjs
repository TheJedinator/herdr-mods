import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Only replace the native Herdr bridge. Git operates on disposable real repositories.
let root, spaces = [];
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
globalThis.herdr = {
  exec: async (cmd, args, { cwd }) => run(cmd, args, cwd), home: () => root, appHome: () => root, readTextFile: async () => null,
  spaces: () => spaces, panes: () => [], agents: () => [], terminals: () => [], checking: () => false,
  hc: async () => ({ code: 0 }), knownAgents: async () => [], notify() {}, pickFolder: async () => null, run() {},
};
const names = Object.keys(globalThis.herdr).join(',');
const hooks = registerHooks({ resolve(name, ctx, next) {
  return name === 'herdr' ? { shortCircuit: true, url: `data:text/javascript,export const {${names}} = globalThis.herdr` } : next(name, ctx);
} });
const { checkout, prSpace, worktreeOf } = await import('../mods/review/checkout.js');
hooks.deregister();

function fixture(t) {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-review-checkout-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => {
    const r = run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], cwd);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  const origin = join(root, 'origin.git'), seed = join(root, 'seed'), clone = join(root, 'clone');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, seed);
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(seed, 'push', '-q', 'origin', 'main');
  git(seed, 'switch', '-qc', 'feat'); git(seed, 'commit', '-q', '--allow-empty', '-m', 'feat'); git(seed, 'push', '-q', 'origin', 'feat');
  git(seed, 'switch', '-qc', 'forkwork', 'main'); git(seed, 'commit', '-q', '--allow-empty', '-m', 'fork work');
  git(seed, 'push', '-q', 'origin', 'forkwork:refs/pull/2/head');
  git(root, 'clone', '-q', origin, clone);
  return { git, clone, pr: { repo: 'o/r', target: 'main', clone, on: null } };
}

test('a same-repo PR gets its own branch tracking origin, and a second checkout reuses the worktree', async t => {
  const { git, clone, pr } = fixture(t);
  const a = await checkout({ ...pr, number: 1, branch: 'feat', fork: false });
  assert.deepEqual([a.made, a.path], [true, join(root, '.herdr/worktrees/o/r/pr-1')]);
  assert.equal(git(a.path, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/feat');
  assert.equal(git(a.path, 'log', '-1', '--format=%s'), 'feat');
  const again = await checkout({ ...pr, number: 1, branch: 'feat', fork: false });
  assert.deepEqual([again.made, again.path], [false, a.path]);
  assert.equal(await worktreeOf(clone, null, 'feat'), a.path);
  assert.equal(git(clone, 'branch', '--show-current'), 'main');
});

test('an existing local branch is used as it is, unpushed commits included', async t => {
  const { git, clone, pr } = fixture(t);
  git(clone, 'branch', 'feat', 'origin/main');
  const tip = git(clone, 'commit-tree', '-p', 'feat', '-m', 'local only', git(clone, 'rev-parse', 'feat^{tree}'));
  git(clone, 'update-ref', 'refs/heads/feat', tip);
  const w = await checkout({ ...pr, number: 1, branch: 'feat', fork: false });
  assert.equal(git(w.path, 'rev-parse', 'HEAD'), tip);
});

test("a fork's PR gets a local pr-N branch at the pull head with no upstream", async t => {
  const { git, pr } = fixture(t);
  const w = await checkout({ ...pr, number: 2, branch: 'forkwork', fork: true });
  assert.equal(git(w.path, 'branch', '--show-current'), 'pr-2');
  assert.equal(git(w.path, 'log', '-1', '--format=%s'), 'fork work');
  assert.notEqual(run('git', ['rev-parse', '--abbrev-ref', '@{u}'], w.path).code, 0);
});

test('without a clone and with the pick cancelled, nothing is made', async () => {
  assert.equal(await checkout({ repo: 'o/r', number: 1, branch: 'feat', fork: false, target: 'main', clone: null, on: null }), null);
});

test("a PR's tab goes to its worktree's space, else its clone's, else the current one", async t => {
  const { clone, pr } = fixture(t);
  const space = (id, folder) => ({ id, folder, machine: null, tabs: [] });
  const c = { main: clone, on: null, space: 'other' };
  const feat = { ...pr, number: 1, branch: 'feat', fork: false };
  spaces = [space('other', join(root, 'other')), space('clone', clone)];
  assert.equal((await prSpace(feat, c)).id, 'clone');
  const w = await checkout(feat);
  spaces.push(space('tree', w.path));
  assert.equal((await prSpace(feat, c)).id, 'tree');
  // A fork's PR is found by its pr-N branch; a Mine row says fork through its head repo.
  const fork = await checkout({ ...pr, number: 2, branch: 'forkwork', fork: true });
  spaces.push(space('fork', fork.path));
  assert.equal((await prSpace({ repo: 'o/r', headRepo: 'someone/r', number: 2, branch: 'forkwork' }, c)).id, 'fork');
  spaces = [space('other', join(root, 'other'))];
  assert.equal((await prSpace(feat, { ...c, main: join(root, 'gone') })).id, 'other');
  assert.equal(await prSpace(feat, null), null);
  spaces = [];
});
