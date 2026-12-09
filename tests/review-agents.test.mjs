import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Only replace the native UI bridge. Git operates on disposable real checkouts.
const bridge = `export const {agents,appHome,checking,exec,home,knownAgents,panes,pickFolder,readTextFile,run,spaces,terminals} = globalThis.herdr;`;
const hooks = registerHooks({ resolve(name, ctx, next) {
  return name === 'herdr' ? { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(bridge)}` } : next(name, ctx);
} });
let f;
globalThis.herdr = {
  agents: () => f.agents, panes: () => [], terminals: () => f.terminals, spaces: () => f.spaces,
  appHome: () => f.root, home: () => f.root, checking: () => false,
  knownAgents: async () => [{ key: 'pi', run: ['pi', '--model', 'chosen'], installed: true }],
  readTextFile: async path => path.endsWith('/projects.json') ? '{"default_agent":"pi"}' : null,
  run: (name, args) => f.actions.push([name, args]),
  pickFolder: async () => { f.picks++; return f.pick; },
  exec: async (cmd, args, { cwd, on }) => {
    assert.equal(on, null);
    if (cmd === 'hc') {
      f.sends.push(args);
      return f.sendResult ?? { code: 0 };
    }
    if (args.includes('ls-remote')) return { code: 0, stdout: `${f.remoteHead}\trefs/heads/topic\n` };
    return f.exec(cmd, args, cwd);
  },
};
const { findAgent, repair, repairOrPick } = await import('../mods/review/agents.js');
hooks.deregister();
delete globalThis.herdr;

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-review-agents-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
  const exec = (cmd, args, cwd) => {
    const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const main = join(root, 'main'), topic = join(root, 'worktree with spaces');
  const git = (...args) => {
    const r = exec('git', args, root);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  const space = (id, folder) => ({ id, machine: null, folder, tabs: [] });
  git('init', '-q', '-b', 'main', main);
  git('-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'start');
  const head = git('-C', main, 'rev-parse', 'HEAD');
  const repo = 'upstream/project', headRepo = 'fork/project';
  git('-C', main, 'remote', 'add', 'origin', `git@github.com:${headRepo}.git`);
  const pr = { repo, headRepo, number: 10, branch: 'topic', target: 'main', head, url: `https://github.com/${repo}/pull/10` };
  f = { root, exec, pr, main, topic, git, space, remoteHead: head, spaces: [space('clone', main)], agents: [], terminals: [], actions: [], sends: [], picks: 0, pick: null };
  return f;
}

test('opens the existing fork writer, even with uncommitted work; identical branch names on the base do not match', async t => {
  const { main, topic, git, pr } = fixture(t);
  git('-C', main, 'worktree', 'add', '-qb', pr.branch, topic);
  f.terminals.push({ address: 't42', state: 'live', program: { agent: true }, status: 'working', foreground: { cwd: topic } });
  f.agents.push({ address: 't42', status: 'working' });
  writeFileSync(join(topic, 'uncommitted'), 'do not touch');
  assert.equal(await findAgent({ ...pr, headRepo: pr.repo }), null);
  assert.deepEqual(await findAgent(pr), { terminal: 't42', status: 'working' });
  assert.match((await repair(pr, 'ci')).message, /opened .*without sending/i);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.actions, [['agent.focus', { terminal: 't42' }]]);
});

for (const kind of ['ci', 'comments']) test(`sends the scoped ${kind} brief once to the matching idle terminal`, async t => {
  const { main, topic, git, pr } = fixture(t);
  pr.headRepo = `fork/${kind}`;
  git('-C', main, 'remote', 'set-url', 'origin', `https://github.com/${pr.headRepo}`);
  git('-C', main, 'worktree', 'add', '-qb', pr.branch, topic);
  f.terminals.push({ address: 't7', state: 'live', program: { agent: true }, status: 'idle', foreground: { cwd: main } },
    { address: 't9', state: 'live', program: { agent: true }, status: 'idle', foreground: { cwd: topic } });
  assert.match((await repair(pr, kind)).message, /sent .*t9/i);
  await assert.rejects(repair(pr, kind), /already starting/);
  const [[...args]] = f.sends;
  const task = args.pop();
  assert.deepEqual(args, ['send', '--if', 'idle', '--', 't9']);
  assert.equal(f.sends.length, 1);
  assert.match(task, kind === 'ci' ? /failing checks/ : /unresolved review threads/);
  assert.ok(task.includes(pr.url) && task.includes(pr.head));
});

test('opens non-idle or unknown status without sending and reports guarded send refusal without retrying', async t => {
  const { main, topic, git, pr } = fixture(t);
  git('-C', main, 'worktree', 'add', '-qb', pr.branch, topic);
  const terminal = { address: 't8', state: 'live', program: { agent: true }, foreground: { cwd: topic } };
  f.terminals.push(terminal);
  for (const status of [undefined, 'blocked', 'done']) {
    terminal.status = status;
    assert.match((await repair(pr, 'ci')).message, /opened .*without sending/i);
  }
  terminal.status = 'idle';
  const exec = f.exec;
  f.exec = (...args) => {
    if (args[1].includes('ls-files')) terminal.status = 'working';
    return exec(...args);
  };
  assert.match((await repair(pr, 'ci')).message, /opened .*without sending/i);
  assert.deepEqual(f.sends, []);
  f.exec = exec;
  terminal.status = 'idle';
  f.sendResult = { code: 1, stderr: 'status no longer idle' };
  await assert.rejects(repair(pr, 'ci'), /status no longer idle/);
  assert.equal(f.sends.length, 1);
  assert.ok(f.actions.every(([name]) => name === 'terminal.peek'));
});

test('refuses dirty or stale linked worktrees instead of moving the branch or launching a writer', async t => {
  const { main, topic, git, pr } = fixture(t);
  git('-C', main, 'worktree', 'add', '-qb', pr.branch, topic);
  const marker = join(topic, 'keep');
  f.terminals.push({ address: 't1', state: 'live', program: { agent: true }, status: 'idle', foreground: { cwd: topic } });
  writeFileSync(marker, 'untracked');
  await assert.rejects(repair(pr, 'comments'), /local changes/);
  rmSync(marker);
  f.remoteHead = 'b'.repeat(40);
  await assert.rejects(repair(pr, 'comments'), /published PR branch changed/);
  await assert.rejects(repair({ ...pr, head: f.remoteHead }, 'comments'), /HEAD no longer matches/);
  assert.equal(git('-C', topic, 'rev-parse', 'HEAD'), pr.head);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.actions, []);
});

test('a base clone or split push destination is not the fork, even if it is the selected space', async t => {
  const { main, git, pr } = fixture(t);
  git('-C', main, 'switch', '-qc', pr.branch);
  f.terminals.push({ address: 't1', state: 'live', program: { agent: true }, status: 'idle', foreground: { cwd: main } });
  git('-C', main, 'remote', 'set-url', '--push', 'origin', `https://github.com/${pr.repo}`);
  assert.deepEqual(await repair(pr, 'ci'), { needClone: true });
  await assert.rejects(repair(pr, 'ci', main), /head fork/);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.actions, []);
});

test('with no known clone, a cancelled pick launches nothing and a picked clone is checked like any other', async t => {
  const { main, git, pr } = fixture(t);
  git('-C', main, 'remote', 'set-url', 'origin', `https://github.com/${pr.repo}`);
  assert.equal(await repairOrPick(pr, 'ci'), null);
  assert.equal(f.picks, 1);
  f.pick = main;
  await assert.rejects(repairOrPick(pr, 'ci'), /head fork/);
  assert.deepEqual([f.picks, f.actions, f.sends], [2, [], []]);
});

test('opens a new tab in the matching worktree space, not the first clone space', async t => {
  const { main, topic, git, pr, space } = fixture(t);
  const headRepo = 'another/project';
  git('-C', main, 'remote', 'set-url', 'origin', `https://github.com/${headRepo}`);
  git('-C', main, 'worktree', 'add', '-qb', pr.branch, topic);
  f.spaces.push(space('right-space', topic));
  await repair({ ...pr, headRepo }, 'ci');
  const [[action, args]] = f.actions;
  assert.deepEqual([action, args.space, args.folder], ['tab.new', 'right-space', topic]);
});

test('creates an isolated fork checkout and launches the configured agent there, not in the clone', async t => {
  const { main, git, pr } = fixture(t);
  const upstream = join(f.root, 'upstream.git');
  git('clone', '-q', '--bare', main, upstream);
  git('-C', upstream, 'branch', pr.branch, pr.head);
  // Validate a GitHub fetch/push URL but keep the actual transport offline.
  const localExec = f.exec;
  f.exec = (cmd, argv, cwd) => {
    if (argv.includes('fetch')) argv = ['-c', `url.file://${upstream}.insteadOf=git@github.com:${pr.headRepo}.git`, ...argv];
    return localExec(cmd, argv, cwd);
  };
  await repair(pr, 'comments');
  const [[action, args]] = f.actions;
  assert.equal(action, 'space.new');
  assert.equal(args.machine, '');
  assert.deepEqual(args.argv, ['pi', '--model', 'chosen']);
  assert.equal(git('-C', args.folder, 'branch', '--show-current'), pr.branch);
  assert.equal(git('-C', args.folder, 'rev-parse', 'HEAD'), pr.head);
  assert.equal(git('-C', main, 'branch', '--show-current'), 'main');
  assert.ok(args.task.includes(pr.url) && args.task.includes(pr.head));
  await assert.rejects(repair(pr, 'ci'), /already starting/);
  assert.equal(f.actions.length, 1);
});
