import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Only the native Herdr bridge is replaced; git runs on disposable real repositories.
let f;
const bridge = `export const {appHome,checking,exec,hc,home,knownAgents,notify,panes,readTextFile,run,spaces}=globalThis.herdr;`;
const hooks = registerHooks({ resolve(name, ctx, next) {
  return name === 'herdr' ? { shortCircuit: true, url: `data:text/javascript,${bridge}` } : next(name, ctx);
} });
globalThis.herdr = {
  home: () => f.root, appHome: () => f.root, checking: () => false,
  spaces: () => f.spaces, panes: () => [], notify() {},
  hc: async () => ({ code: 0 }),
  run: (name, args) => {
    f.actions.push([name, args]);
    if (name === 'space.new') f.spaces.push({ id: `s${f.spaces.length + 1}`, folder: args.folder, tabs: [{ id: `t${f.spaces.length + 1}` }] });
  },
  knownAgents: async () => [{ key: 'pi', run: ['pi', '--model', 'chosen'], installed: true }],
  readTextFile: async (path) => path.endsWith('/settings.json') ? JSON.stringify({ worktrees: { directory: '~/.herdr/worktrees' } }) : null,
  exec: async (cmd, args, { cwd } = {}) => {
    if (cmd === 'gh') return f.gh(cmd, args, cwd);
    return f.exec(cmd, args, cwd);
  },
};
const { branchFor, branches, createSpace, expand, listStarts, mainCheckout, planStart, prNumber, pullRequests, slug, typedStart, worktreeOn } =
  await import('../mods/space-launcher/create.js');
hooks.deregister();
delete globalThis.herdr;

function fixture(t) {
  f = { root: realpathSync(mkdtempSync(join(tmpdir(), 'herdr-space-launcher-'))), actions: [], spaces: [], gh: async () => ({ code: 1, stdout: '', stderr: 'no gh' }) };
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: f.root, XDG_CONFIG_HOME: f.root, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
  f.exec = (cmd, args, cwd) => {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const git = (cwd, ...args) => {
    const r = f.exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], cwd);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  const origin = join(f.root, 'origin.git'), seed = join(f.root, 'seed'), clone = join(f.root, 'work', 'project');
  git(f.root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(f.root, 'clone', '-q', origin, seed);
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(seed, 'push', '-q', 'origin', 'main');
  git(seed, 'switch', '-qc', 'feat');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'feat work');
  git(seed, 'push', '-q', 'origin', 'feat');
  git(seed, 'switch', '-qc', 'forkwork', 'main');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'fork work');
  git(seed, 'push', '-q', 'origin', 'forkwork:refs/pull/7/head');
  git(seed, 'push', '-q', 'origin', 'forkwork:refs/heads/fork-branch');
  git(f.root, 'clone', '-q', origin, clone);
  git(clone, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  // A real space appears for each space.new, the way Herdr's does.
  f.spaces = [{ id: 's0', folder: clone, tabs: [{ id: 't0' }] }];
  return { git, clone, origin };
}

const cx = { sleep: async () => {} };
const step = () => {};

test('a branch name is generated or prefixed, and qualified names pass through', () => {
  assert.match(branchFor('', ''), /^[a-z]+-[a-z]+$/);
  assert.equal(branchFor('feature-x', 'dev'), 'dev/feature-x');
  assert.equal(branchFor('team/thing', 'dev'), 'team/thing');
  assert.match(branchFor('   ', ''), /^[a-z]+-[a-z]+$/);
});

test('a PR number is read from a number, a #number or a pull request link', () => {
  assert.equal(prNumber('12'), 12);
  assert.equal(prNumber(' #12 '), 12);
  assert.equal(prNumber('https://github.com/o/r/pull/345'), 345);
  assert.equal(prNumber('https://ghe.example.com/o/r/pull/7/'), 7);
  assert.equal(prNumber(''), null);
  assert.equal(prNumber('abc'), null);
  assert.equal(prNumber('0'), null);
  assert.equal(prNumber('https://github.com/o/r/issues/9'), null);
});

test('a slug keeps unicode letters and never yields an empty folder', () => {
  assert.equal(slug('dev/fix login'), 'dev-fix-login');
  assert.equal(slug('feat/übergabe'), 'feat-übergabe');
  assert.match(slug('+++'), /^branch-[0-9a-f]{8}$/);
});

test('expand turns ~ into the home folder', () => {
  assert.equal(expand('~/x/y', '/Users/me'), '/Users/me/x/y');
  assert.equal(expand('~/', '/Users/me'), '/Users/me/');
  assert.equal(expand('/abs', '/Users/me'), '/abs');
});

test("the branch list is local-only, newest first, with origin's default and any worktree", async (t) => {
  const { git, clone } = fixture(t);
  const tree = join(f.root, 'worktrees', 'project', 'feat');
  git(clone, 'worktree', 'add', '-q', '-b', 'feat', tree, 'origin/feat');
  const list = await branches(clone);
  assert.equal(list.defaultBranch, 'main');
  const names = list.branches.map((b) => b.name);
  assert.ok(names.includes('main') && names.includes('feat'));
  // Origin's branches are already in the clone, so they cost nothing to list.
  assert.ok(names.includes('fork-branch'));
  const feat = list.branches.find((b) => b.name === 'feat');
  assert.deepEqual([feat.local, feat.remote, feat.worktree], [true, true, tree]);
  const remote = list.branches.find((b) => b.name === 'fork-branch');
  assert.deepEqual([remote.local, remote.remote], [false, true]);
  assert.equal(await worktreeOn(clone, 'feat'), tree);
  assert.equal(await worktreeOn(clone, 'main'), clone);
  assert.equal(await worktreeOn(clone, 'nope'), null);
});

test('open PRs come from gh, and an unavailable gh is an empty list', async (t) => {
  const { clone } = fixture(t);
  assert.deepEqual(await pullRequests(clone), []);
  f.gh = async (cmd, args) => {
    assert.deepEqual(args.slice(0, 2), ['pr', 'list']);
    return { code: 0, stdout: JSON.stringify([
      { number: 7, title: 'Fork work', headRefName: 'forkwork', isCrossRepository: true },
      { number: 8, title: 'Unnamed branch' },
    ]) };
  };
  assert.deepEqual(await pullRequests(clone), [{ number: 7, title: 'Fork work', branch: 'forkwork', fork: true }]);
});

test('the start-from list offers the default branch, branches, then PRs, filtered by any of their text', () => {
  const available = { defaultBranch: 'main', branches: [
    { name: 'mainentance', local: true, remote: true, worktree: null },
    { name: 'feat/x', local: false, remote: true, worktree: '/w/x' },
  ] };
  const prs = [
    { number: 12, title: 'Fix the login race', branch: 'login-race', fork: false },
    { number: 13, title: 'Unrelated', branch: 'other', fork: true },
  ];
  const all = listStarts({ available, prs });
  assert.deepEqual(all.map((r) => r.kind), ['default', 'header', 'pr', 'pr', 'header', 'branch', 'branch']);
  assert.deepEqual(all.slice(5).map((r) => r.hint), ['local', 'open worktree']);
  assert.deepEqual(all.map((r) => r.label).slice(0, 4), ["origin's default branch", 'Pull requests', '#12 Fix the login race', '#13 Unrelated']);
  // A filter matches a branch name, or a PR's number, title or head branch.
  assert.deepEqual(listStarts({ available, prs, filter: 'maintenance' }), []);
  assert.deepEqual(listStarts({ available, prs, filter: 'nent' }).map((r) => r.label), ['Branches', 'mainentance']);
  assert.deepEqual(listStarts({ available, prs, filter: 'feat' }).map((r) => r.name).filter(Boolean), ['feat/x']);
  const numbers = (filter) => listStarts({ available, prs, filter }).filter((r) => r.kind === 'pr').map((r) => r.number);
  assert.deepEqual(numbers('login race'), [12]);
  assert.deepEqual(numbers('race login'), [12]);
  assert.deepEqual(numbers('login-race'), [12]);
  assert.deepEqual(numbers('13'), [13]);
  assert.deepEqual(numbers('FIX'), [12]);
  assert.deepEqual(numbers('nothing here'), []);
});

test('typed text is read as a PR number or a branch name, never guessed as both', () => {
  const rows = [{ kind: 'branch', name: 'release-1' }, { kind: 'pr', number: 5 }];
  assert.deepEqual(typedStart('', rows), { kind: 'default' });
  assert.deepEqual(typedStart('   ', rows), { kind: 'default' });
  // PR shapes.
  assert.deepEqual(typedStart('#37247', rows), { kind: 'pr', number: 37247 });
  assert.deepEqual(typedStart('37247', rows), { kind: 'pr', number: 37247 });
  assert.deepEqual(typedStart('https://github.com/o/r/pull/345', rows), { kind: 'pr', number: 345 });
  // Branch names, including ones that look like nothing else.
  assert.deepEqual(typedStart('feature-x', rows), { kind: 'branch', name: 'feature-x' });
  assert.deepEqual(typedStart('origin/feature-x', rows), { kind: 'branch', name: 'feature-x' });
  // An exact branch match keeps its stored spelling.
  assert.deepEqual(typedStart('RELEASE-1', rows), { kind: 'branch', name: 'release-1' });
  // A number that names a branch is the branch; a number that does not is a PR.
  assert.deepEqual(typedStart('5', [{ kind: 'branch', name: '5' }]), { kind: 'branch', name: '5' });
  assert.deepEqual(typedStart('37247', []), { kind: 'pr', number: 37247 });
});

test('the unfiltered list keeps a few PRs and still shows branches; the filtered list grows', () => {
  const available = { defaultBranch: 'main', branches: Array.from({ length: 200 }, (_, i) => ({ name: `b${i}`, local: true, remote: false, worktree: null })) };
  const prs = Array.from({ length: 200 }, (_, i) => ({ number: i + 1, title: `PR ${i}`, branch: `h${i}`, fork: false }));
  const rows = listStarts({ available, prs });
  assert.equal(rows.filter((r) => r.kind === 'pr').length, 3);
  assert.equal(rows.filter((r) => r.kind === 'branch').length, 60);
  const wide = listStarts({ available, prs, filter: '1' });
  assert.equal(wide.filter((r) => r.kind === 'pr').length, 60);
});

test('a same-repo PR starts from its own branch, fetched on its own', async (t) => {
  const { git, clone } = fixture(t);
  f.gh = async () => ({ code: 0, stdout: JSON.stringify({ headRefName: 'feat', isCrossRepository: false }) });
  const plan = await planStart(clone, { kind: 'pr', number: 7 });
  assert.deepEqual(plan, { ref: 'origin/feat', branch: 'feat' });
  assert.equal(git(clone, 'log', '-1', '--format=%s', 'origin/feat'), 'feat work');
});

test("a fork's PR starts from GitHub's pull ref and names the branch pr-N", async (t) => {
  const { git, clone } = fixture(t);
  f.gh = async () => ({ code: 0, stdout: JSON.stringify({ headRefName: 'forkwork', isCrossRepository: true }) });
  assert.deepEqual(await planStart(clone, { kind: 'pr', number: 7 }), { ref: 'origin/pr-7', branch: 'pr-7' });
  assert.equal(git(clone, 'rev-parse', 'origin/pr-7'), git(clone, 'rev-parse', 'refs/remotes/origin/pr-7'));
});

test('without gh, a PR number still comes from the pull ref', async (t) => {
  const { clone } = fixture(t);
  assert.deepEqual(await planStart(clone, { kind: 'pr', number: 7 }), { ref: 'origin/pr-7', branch: 'pr-7' });
  await assert.rejects(planStart(clone, { kind: 'pr', number: 404 }), /refs\/pull\/404\/head/);
});

test('a local branch starts as it is; an origin-only branch is fetched by name', async (t) => {
  const { git, clone } = fixture(t);
  git(clone, 'branch', 'local-only', 'origin/main');
  assert.deepEqual(await planStart(clone, { kind: 'branch', name: 'local-only' }), { ref: 'local-only', branch: 'local-only' });
  assert.deepEqual(await planStart(clone, { kind: 'branch', name: 'origin/feat' }), { ref: 'origin/feat', branch: 'feat' });
  assert.ok(git(clone, 'rev-parse', '--verify', 'refs/remotes/origin/feat'));
  await assert.rejects(planStart(clone, { kind: 'branch', name: 'nope' }), /There is no branch nope/);
});

test("the default start is origin's default branch and needs no full fetch", async (t) => {
  const { git, clone } = fixture(t);
  assert.deepEqual(await planStart(clone, { kind: 'default' }), { ref: 'origin/main', branch: null });
  // The fetch is one ref: an unrelated branch is untouched.
  git(join(f.root, 'origin.git'), 'update-ref', 'refs/heads/far-away', git(clone, 'rev-parse', 'HEAD'));
  await planStart(clone, { kind: 'default' });
  assert.notEqual(f.exec('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/far-away'], clone).code, 0);
});

test('in a repo, the space opens in a new worktree on the chosen branch', async (t) => {
  const { git, clone } = fixture(t);
  const made = await createSpace({ folder: clone, typed: 'feature-x', agent: 'pi', start: { kind: 'branch', name: 'feat' } }, step, cx);
  assert.deepEqual([made.branch, made.made, made.reused], ['feature-x', true, false]);
  assert.equal(made.path, join(f.root, '.herdr', 'worktrees', 'project', 'feature-x'));
  assert.equal(git(made.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature-x');
  assert.equal(git(made.path, 'log', '-1', '--format=%s'), 'feat work');
  assert.equal(git(clone, 'branch', '--show-current'), 'main');
  assert.deepEqual(f.actions.find(([name]) => name === 'space.new'),
    ['space.new', { folder: made.path, tab: 'pi', argv: ['pi', '--model', 'chosen'] }]);
});

test('a PR whose branch already has a worktree opens that worktree instead of failing', async (t) => {
  const { git, clone } = fixture(t);
  const first = await createSpace({ folder: clone, typed: '', agent: 'pi', start: { kind: 'branch', name: 'feat' } }, step, cx);
  assert.equal(first.branch, 'feat');
  // Second time: the PR names the same branch, and a worktree already holds it.
  f.gh = async () => ({ code: 0, stdout: JSON.stringify({ headRefName: 'feat', isCrossRepository: false }) });
  const again = await createSpace({ folder: clone, typed: '', agent: 'pi', start: { kind: 'pr', number: 7 } }, step, cx);
  assert.deepEqual([again.path, again.made, again.reused], [first.path, false, true]);
  assert.equal(f.actions.filter(([name]) => name === 'space.new').length, 1, 'one space, not two');
  // And a branch that exists but has no worktree is checked out, not re-created.
  const third = await createSpace({ folder: clone, typed: 'feat', agent: 'pi', start: { kind: 'default' } }, step, cx);
  assert.deepEqual([third.path, third.made, third.reused], [first.path, false, true]);
  assert.equal(git(clone, 'show-ref', '--verify', '--quiet', 'refs/heads/feat').split('\n').length, 1);
});

test('outside a repo the space opens in the folder itself, with no worktree', async (t) => {
  fixture(t);
  const folder = join(f.root, 'plain');
  spawnSync('mkdir', ['-p', folder]);
  const made = await createSpace({ folder, typed: '', agent: 'pi', start: { kind: 'default' } }, step, cx);
  assert.deepEqual([made.path, made.branch, made.made], [folder, null, false]);
  assert.deepEqual(f.actions.find(([name]) => name === 'space.new'), ['space.new', { folder, tab: 'pi', argv: ['pi', '--model', 'chosen'] }]);
});

test('a space already open at the folder is shown, not replaced', async (t) => {
  fixture(t);
  const folder = join(f.root, 'plain');
  spawnSync('mkdir', ['-p', folder]);
  f.spaces.push({ id: 's9', folder, tabs: [{ id: 't9' }] });
  f.actions.length = 0;
  const made = await createSpace({ folder, typed: '', agent: 'pi', start: { kind: 'default' } }, step, cx);
  assert.equal(made.space, 's9');
  assert.ok(!f.actions.some(([name]) => name === 'space.new'));
});

test('a launcher started in a linked worktree cuts from the main checkout', async (t) => {
  const { git, clone } = fixture(t);
  const tree = join(f.root, 'worktrees', 'project', 'feat');
  git(clone, 'worktree', 'add', '-q', '-b', 'feat', tree, 'origin/feat');
  assert.equal(await mainCheckout(tree), clone);
  assert.equal(await mainCheckout(join(f.root, 'missing')), null);
  const made = await createSpace({ folder: tree, typed: 'second', agent: 'pi', start: { kind: 'default' } }, step, cx);
  assert.equal(git(made.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'second');
  assert.ok(!made.path.includes('/worktrees/project/feat/'));
});

test('a folder that does not exist is refused before git runs', async (t) => {
  fixture(t);
  await assert.rejects(createSpace({ folder: join(f.root, 'missing'), typed: '', agent: 'pi', start: { kind: 'default' } }, step, cx),
    /is not a folder/);
});
