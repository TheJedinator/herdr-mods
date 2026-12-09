import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inventory, removalBlock, removeWorktree, rowStates } from '../mods/my-worktrees/worktrees.js';

const repoName = 'example/project';
const branch = 'topic';
const ref = `refs/heads/${branch}`;

function fixture(t, { squash = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-worktrees-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
  const main = join(root, 'main'), topic = join(root, 'topic with spaces\nand a newline');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '-q', '-b', 'main', main);
  git(main, 'config', 'user.name', 'Worktree Test');
  git(main, 'config', 'user.email', 'test@example.invalid');
  git(main, 'remote', 'add', 'origin', `https://github.com/${repoName}.git`);
  writeFileSync(join(main, '.gitignore'), 'local-secret\n');
  writeFileSync(join(main, 'tracked'), 'base\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  git(main, 'worktree', 'add', '-q', '-b', branch, topic);
  if (squash) {
    writeFileSync(join(topic, 'tracked'), 'topic change\n');
    git(topic, 'commit', '-qam', 'topic commit');
    git(main, 'merge', '-q', '--squash', branch);
    git(main, 'commit', '-qm', 'squash topic');
  }
  const head = git(topic, 'rev-parse', 'HEAD'), defaultHead = git(main, 'rev-parse', 'HEAD');
  const pull = (overrides = {}) => ({
    number: 12, state: 'MERGED', url: 'https://github.com/example/project/pull/12', createdAt: '2026-01-01',
    headRefName: branch, headRefOid: head, headRepository: { nameWithOwner: repoName },
    baseRefName: 'main', baseRepository: { nameWithOwner: repoName }, mergeCommit: { oid: defaultHead },
    ...overrides,
  });
  const service = { pulls: squash ? [pull()] : [], unavailable: false, more: false, defaultHead, compare: null };
  const exec = async (command, args, options) => {
    if (command === 'gh') {
      if (service.unavailable) return { code: 1, stderr: 'unavailable' };
      if (args[3]?.includes('/compare/')) return service.compare?.(args[3]) ?? { code: 1, stderr: 'comparison unavailable' };
      const queried = args.find(a => a.startsWith('branch='))?.slice(7);
      return { code: 0, stdout: JSON.stringify({ data: { repository: {
        nameWithOwner: repoName, defaultBranchRef: { name: 'main', target: { oid: service.defaultHead } },
        ref: null, parent: null, pullRequests: { pageInfo: { hasNextPage: service.more }, nodes: service.pulls.filter(pr => pr.headRefName === queried) },
      } } }) };
    }
    const r = spawnSync(command, args, { cwd: options?.cwd, encoding: 'utf8', env });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const scan = async (cwd = main) => {
    const repo = await inventory(exec, cwd);
    return { repo, row: repo.rows.find(w => w.path === topic) };
  };
  const remove = ({ repo, row }, runner = exec, cwd = repo.top) => removeWorktree(runner, cwd, repo, row, () => {});
  const registration = path => git(main, 'worktree', 'list', '--porcelain', '-z').includes(`worktree ${path}\0`);
  const hasRef = () => spawnSync('git', ['show-ref', '--verify', '--quiet', ref], { cwd: main, env }).status === 0;
  return { root, main, topic, git, head, scan, remove, registration, hasRef, service, pull, exec };
}

test('removes a merged linked worktree containing only ignored changes and its exact branch, not the main checkout', async t => {
  const f = fixture(t);
  const shot = await f.scan();
  writeFileSync(join(f.topic, 'local-secret'), 'ignored fixture');
  assert.equal(removalBlock(shot.repo, shot.row), null);
  assert.equal((await f.remove(shot)).warning, null);
  assert.ok(!existsSync(f.topic) && !f.registration(f.topic) && !f.hasRef());
  assert.ok(existsSync(f.main) && f.registration(f.main));
});

test('safe squash cleanup requires the exact head and a merge commit still in the verified default branch', async t => {
  const f = fixture(t, { squash: true });
  assert.throws(() => f.git(f.main, 'merge-base', '--is-ancestor', f.head, 'main'), { status: 1 });
  const shot = await f.scan();
  assert.ok(rowStates(shot.repo, shot.row).includes('#12 merged'));
  f.service.pulls = [f.pull({ mergeCommit: { oid: f.head } })];
  await assert.rejects(f.remove(shot), /Could not verify/);
  f.service.pulls = [f.pull({ baseRefName: 'not-the-default' })];
  await assert.rejects(f.remove(shot), /Could not verify/);
  f.service.pulls = [f.pull({ headRefOid: 'a'.repeat(40) })];
  await assert.rejects(f.remove(shot), /Could not verify/);
  assert.ok(existsSync(f.topic) && f.hasRef());
  f.service.pulls = [f.pull()];
  assert.equal((await f.remove(shot)).warning, null);
  assert.ok(!existsSync(f.topic) && !f.hasRef());
});

test('uses exact GitHub comparison when the default tip has not been fetched locally', async t => {
  const f = fixture(t);
  const shot = await f.scan();
  f.service.defaultHead = 'a'.repeat(40);
  const relation = (status, mergeBase) => endpoint => endpoint.includes(`${f.head}...${f.service.defaultHead}`)
    ? { code: 0, stdout: JSON.stringify({ base: f.head, mergeBase, status }) } : { code: 1 };
  f.service.compare = relation('diverged', 'b'.repeat(40));
  await assert.rejects(f.remove(shot), /Could not verify/);
  assert.ok(existsSync(f.topic) && f.hasRef());
  f.service.compare = relation('ahead', f.head);
  assert.equal((await f.remove(shot)).warning, null);
  assert.ok(!existsSync(f.topic) && !f.hasRef());
});

for (const [label, change, reason] of [
  ['new commits', f => f.git(f.topic, 'commit', '--allow-empty', '-qm', 'new work'), /HEAD changed/],
  ['tracked changes', f => writeFileSync(join(f.topic, 'tracked'), 'new work\n'), /has changes/],
  ['untracked changes', f => writeFileSync(join(f.topic, 'untracked'), 'new work\n'), /has changes/],
  ['a new lock', f => f.git(f.main, 'worktree', 'lock', f.topic), /locked/],
  ['a Git operation', f => writeFileSync(join(f.git(f.topic, 'rev-parse', '--absolute-git-dir'), 'BISECT_START'), `${branch}\n`), /Git operation/],
  ['a newly opened PR', f => { f.service.pulls = [f.pull({ state: 'OPEN' })]; }, /open PR/],
  ['incomplete PR scope', f => { f.service.more = true; }, /Could not verify/],
  ['unavailable GitHub', f => { f.service.unavailable = true; }, /GitHub status unavailable/],
  ['hidden changes', f => {
    f.git(f.topic, 'update-index', '--assume-unchanged', 'tracked');
    writeFileSync(join(f.topic, 'tracked'), 'keep me\n');
  }, /hidden from Git status/],
]) {
  test(`refuses cleanup after confirmation snapshot gains ${label}`, async t => {
    const f = fixture(t);
    const shot = await f.scan();
    change(f);
    await assert.rejects(f.remove(shot), reason);
    assert.ok(existsSync(f.topic) && f.registration(f.topic) && f.hasRef());
  });
}

test('protects both the main worktree and the active worktree', async t => {
  const f = fixture(t);
  const active = await f.scan(f.topic);
  await assert.rejects(f.remove(active), /Main and active/);
  const main = active.repo.rows.find(row => row.main);
  await assert.rejects(f.remove({ ...active, row: main }), /Main and active/);
  assert.ok(f.registration(f.main) && f.registration(f.topic) && f.hasRef());
});

test('leaves missing registrations informational without pruning any unrelated path', async t => {
  const f = fixture(t);
  const shot = await f.scan();
  const other = join(f.root, 'other');
  f.git(f.main, 'worktree', 'add', '-q', '-b', 'other', other);
  rmSync(f.topic, { recursive: true });
  rmSync(other, { recursive: true });
  const fresh = await f.scan();
  assert.match(rowStates(fresh.repo, fresh.row).join(' '), /Missing or unavailable/);
  await assert.rejects(f.remove(shot), /not pruned/);
  assert.ok(f.registration(f.topic) && f.registration(other) && f.hasRef());
});

test('removes the directory but keeps a branch checked out in another worktree', async t => {
  const f = fixture(t);
  const another = join(f.root, 'another');
  f.git(f.main, 'worktree', 'add', '-q', '--force', another, branch);
  const result = await f.remove(await f.scan());
  assert.match(result.warning, /checked out elsewhere/);
  assert.ok(!existsSync(f.topic) && f.registration(another) && f.hasRef());
});

test('expected-OID deletion cannot lose a commit made after the final branch check', async t => {
  const f = fixture(t);
  const shot = await f.scan();
  let nextHead;
  const runner = async (command, args, options) => {
    if (command === 'git' && args.includes('update-ref')) {
      f.git(f.main, 'commit', '--allow-empty', '-qm', 'keep this commit');
      nextHead = f.git(f.main, 'rev-parse', 'HEAD');
      f.git(f.main, 'update-ref', ref, nextHead, f.head);
    }
    return f.exec(command, args, options);
  };
  const result = await f.remove(shot, runner);
  assert.match(result.warning, /Worktree removed; could not delete branch/);
  assert.ok(!existsSync(f.topic));
  assert.equal(f.git(f.main, 'rev-parse', ref), nextHead);
});
