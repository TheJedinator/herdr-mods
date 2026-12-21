import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';

// Record text and click handlers; leave all decisions to the real list.
function element() {
  const parts = [];
  const e = new Proxy({ parts,
    child(value) { parts.push(value); return e; },
    children(values) { parts.push(...values); return e; },
    when(on, build) { if (on) build(e); return e; },
    on_click(handler) { e.click = handler; return e; },
  }, { get: (target, key) => key in target ? target[key] : () => e });
  return e;
}
// A popover keeps its trigger and content as children so the tree can reach the menu rows.
class Popover {
  constructor(id) { this.id = id; this.parts = []; }
  open(value) { this.opened = value; return this; }
  on_open_change(fn) { this.change = fn; return this; }
  trigger(el) { this.parts.push(el); return this; }
  content(el) { this.contentEl = el; this.parts.push(el); return this; }
}
const services = {};
const binding = (name) => (...args) => services[name](...args);
// Native Herdr modules do not exist on Node's module search path. Resolve only
// these names to virtual ESM modules; the list and its handlers stay intact.
const natives = {
  'gpui-kit': { div: element, svg: path => element().child(path) },
  'gpui-base': { h_flex: element, v_flex: element, Popover: { new: id => new Popover(id) } },
  herdr: { agents: () => [], appHome: () => '/unused', readTextFile: async () => null, run: binding('run'), exec: async () => ({ code: 1 }) },
  './mine.js': { loadPRs: binding('loadPRs') },
  './agents.js': { findAgent: binding('findAgent'), repairOrPick: binding('repairOrPick') },
  './clones.js': { prefetch: async () => {} },
};
globalThis.mineListTestModules = natives;
const hooks = registerHooks({ resolve(name, context, next) {
  return Object.hasOwn(natives, name)
    ? { url: `data:text/javascript,${encodeURIComponent(`export const {${Object.keys(natives[name])}} = globalThis.mineListTestModules[${JSON.stringify(name)}]`)}`, shortCircuit: true }
    : next(name, context);
} });
const { MinePRs } = await import('../mods/review/mine-list.js');
hooks.deregister();

async function fixture() {
  const pr = { url: 'https://github.com/o/r/pull/4', repo: 'o/r', title: 'Fix', number: 4, branch: 'fix-login', target: 'main', head: 'abc',
    activity: '2026-05-01', unresolved: 2, ready: true, status: 'Ready', tone: 'green', failed: true };
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v),
  } });
  Object.assign(services, { loadPRs: async () => [pr], findAgent: async () => null, repairOrPick: async () => null });
  const opened = [], announced = [], picked = [];
  const panel = { dry: false, open: (p, _cx, view) => opened.push([p.number, view]), badge() {},
    pick: p => picked.push(p.number), announce: async (p, title, level) => { announced.push([title, level]); } };
  let work;
  const cx = { notify() {}, stop_propagation() {}, spawn(fn) { work = fn(cx); } };
  const list = new MinePRs(panel);
  list.refresh(cx); await work;
  const walk = function* (el) { yield el; for (const part of el.parts ?? []) yield* walk(part); };
  const tree = () => [...walk(element().children(list.body({}, '', null, [], [])))];
  const click = label => {
    const el = tree().find(node => node.parts?.includes(label));
    assert.ok(el && Object.hasOwn(el, 'click'), `Missing enabled ${label} action`);
    return () => el.click({}, cx);
  };
  return { pr, list, cx, click, tree, opened, announced, picked, store, done: () => work };
}

test('attention comes first, ready second, and waiting and merged start folded', async () => {
  const f = await fixture();
  services.loadPRs = async () => [
    { ...f.pr, title: 'Pending review', ready: false, failed: false, unresolved: 0, activity: null },
    { ...f.pr, title: 'Review feedback', failed: false },
    { ...f.pr, title: 'Broken CI', needsAuthor: true, ready: false, unresolved: 0 },
    { ...f.pr, title: 'Ship this', failed: false, unresolved: 0, activity: null },
    { ...f.pr, title: 'Already merged', merged: true },
  ];
  f.list.refresh(f.cx); await f.done();
  const order = ['Your move', 'Review feedback', 'Broken CI', 'Ready to merge', 'Ship this', 'Waiting on others', 'Recently merged'];
  assert.deepEqual(f.tree().filter(item => order.includes(item)), order);
  assert.ok(!f.tree().includes('Pending review') && !f.tree().includes('Already merged'));
  const heading = f.tree().find(node => Object.hasOwn(node, 'click') && node.parts?.some(p => p.parts?.includes('Recently merged')));
  heading.click({}, f.cx);
  assert.ok(f.tree().includes('Already merged'));
});

test('rows group under their repo heading, and each row names its PR number and branch', async () => {
  const f = await fixture();
  services.loadPRs = async () => [
    { ...f.pr, number: 4, title: 'First', branch: 'branch-one' },
    { ...f.pr, number: 5, url: 'https://github.com/o/other/pull/5', repo: 'o/other', title: 'Second', branch: 'branch-two' },
    { ...f.pr, number: 6, title: 'Third', branch: 'branch-three' },
  ];
  f.list.refresh(f.cx); await f.done();
  const items = f.tree();
  assert.equal(items.filter(item => item === 'o/r').length, 1, 'one repo heading for both o/r rows');
  assert.ok(items.includes('o/other'));
  for (const want of ['#4', 'First', 'branch-one', '#5', 'Second', 'branch-two', '#6', 'Third', 'branch-three']) {
    assert.ok(items.includes(want), `missing ${want}`);
  }
});

test('a row names one reason; comments to answer open the conversation on them', async () => {
  const f = await fixture();
  assert.ok(f.tree().includes('2 comments to answer') && !f.tree().includes('CI failing'));
  f.click('2 comments to answer')();
  assert.deepEqual(f.opened, [[4, 'unresolved']]);
  assert.deepEqual(f.picked, [4]);
  services.loadPRs = async () => [{ ...f.pr, unresolved: 0 }];
  f.list.refresh(f.cx); await f.done();
  assert.ok(f.tree().includes('CI failing'));
});

test('threads I answered last wait on the reviewer, so the PR is not my move', async () => {
  const f = await fixture();
  services.loadPRs = async () => [{ ...f.pr, failed: false, ready: false, status: 'Waiting for review', unresolved: 2, unanswered: 0, activity: null }];
  f.list.refresh(f.cx); await f.done();
  assert.ok(!f.tree().includes('Your move'));
  assert.ok(f.tree().includes('Waiting on others'));
  f.list.waiting = true;
  assert.ok(f.tree().includes('Waiting for review · 2 open threads'));
});

test('secondary actions hide behind ⋯, so a row carries no merge button', async () => {
  const f = await fixture();
  f.click('⋯')();
  assert.ok(!f.tree().some(item => typeof item === 'string' && /Merge/.test(item)));
  f.click('Threads')();
  assert.deepEqual(f.opened, [[4, 'threads']]);
});

test('new feedback stays actionable until the threads have been read', async () => {
  const f = await fixture();
  services.loadPRs = async () => [{ ...f.pr, ready: false, failed: false, unresolved: 0 }];
  f.list.refresh(f.cx); await f.done();
  f.click('New feedback')();
  assert.deepEqual(f.opened, [[4, 'threads']]);
  assert.ok(f.tree().includes('Your move'));
  f.store.set(`review.seen:${f.pr.url}`, f.pr.activity);
  assert.ok(!f.tree().includes('Your move') && f.tree().includes('Waiting on others'));
});

test('duplicate clicks start one repair; a cancelled clone pick leaves no message', async () => {
  const f = await fixture(), calls = []; let finish;
  services.repairOrPick = (_pr, kind) => { calls.push(kind); return new Promise(resolve => { finish = resolve; }); };
  f.click('⋯')();
  const first = f.click('Fix CI'); first(); first();
  finish(null); await f.done();
  assert.deepEqual(calls, ['ci']);
  f.click('Address comments')(); finish('Started pi'); await f.done();
  assert.deepEqual(calls, ['ci', 'comments']);
  assert.ok(f.tree().includes('Started pi'));
});

test('only the pending action shows progress in its menu row', async () => {
  const f = await fixture();
  let finish;
  services.repairOrPick = () => new Promise(resolve => { finish = resolve; });
  f.click('⋯')();
  const spinning = () => f.tree().filter(node => node.parts?.some(child => child.parts?.includes('mods/workspace-chrome/spinner.svg')))
    .map(node => node.parts.find(child => typeof child === 'string'));
  f.click('Fix CI')();
  assert.deepEqual(spinning(), ['Fix CI']);
  finish(null); await f.done(); assert.deepEqual(spinning(), []);
});

test('idle agents offer task delivery; working agents only offer viewing', async () => {
  const f = await fixture();
  services.findAgent = async () => ({ terminal: 't1', status: 'idle' });
  services.repairOrPick = async (_, kind) => `Sent ${kind} task to t1`;
  f.list.refresh(f.cx); await f.done();
  f.click('⋯')();
  f.click('Ask agent to fix CI')(); await f.done();
  assert.ok(f.tree().includes('Sent ci task to t1'));
  services.findAgent = async () => ({ terminal: 't1', status: 'working' });
  f.list.refresh(f.cx); await f.done();
  f.click('⋯')();
  assert.ok(f.tree().includes('View working agent'));
  assert.ok(!f.tree().some(item => ['Fix CI', 'Ask agent to fix CI', 'Address comments', 'Ask agent to address comments'].includes(item)));
});

test('the keyboard list leaves folded rows out, so arrows never land on a hidden PR', async () => {
  const f = await fixture();
  services.loadPRs = async () => [
    { ...f.pr, title: 'Needs me', failed: false },
    { ...f.pr, number: 5, title: 'Ship it', ready: true, failed: false, unresolved: 0, activity: null },
    { ...f.pr, number: 6, title: 'Waiting', ready: false, failed: false, unresolved: 0, activity: null },
    { ...f.pr, number: 7, title: 'Merged', merged: true },
  ];
  f.list.refresh(f.cx); await f.done();
  assert.deepEqual(f.list.list('').map(pr => pr.title), ['Needs me', 'Ship it']);
  f.list.waiting = true;
  assert.deepEqual(f.list.list('').map(pr => pr.title), ['Needs me', 'Ship it', 'Waiting']);
});

test('the list draws the last snapshot at once and announces what changed since', async () => {
  const f = await fixture();
  assert.equal(JSON.parse(f.store.get('review.mine'))[0].number, 4);
  const restarted = new MinePRs({ announce: async (p, title, level) => f.announced.push([title, level]), badge() {} });
  assert.ok(restarted.loaded && restarted.rows[0].title === 'Fix');
  const was = { ...f.pr, ready: false, failed: false, changesRequested: false, merged: false };
  const after = async now => { f.announced.length = 0; await restarted.announce(new Map([[f.pr.url, was]]), [{ ...was, ...now }]); return f.announced; };
  assert.deepEqual(await after({ merged: true }), [['Merged: #4', 'success']]);
  assert.deepEqual(await after({ ready: true, status: 'Ready to merge' }), [['Ready to merge: #4', 'success']]);
  assert.deepEqual(await after({ failed: true }), [['CI failing: #4', 'error']]);
  assert.deepEqual(await after({ changesRequested: true }), [['Changes requested: #4', 'warning']]);
  assert.deepEqual(await after({ activity: '2026-06-01' }), [['New feedback: #4', 'info']]);
  assert.deepEqual(await after({}), []);
});

// The hidden-row notice states the count only: GitHub's own message names the organization
// it refused, and that name must not reach the window.
test('refused rows are counted, and GitHub’s message never reaches the window', async () => {
  const f = await fixture();
  services.loadPRs = async (_login, hidden) => {
    hidden.push('The `acme-internal` organization has an IP allow list enabled');
    return [f.pr];
  };
  f.list.refresh(f.cx); await f.done();
  assert.ok(f.tree().includes('1 pull request(s) hidden: GitHub refused access.'));
  assert.ok(!f.tree().some(item => typeof item === 'string' && item.includes('acme-internal')));
});

test('a stacked PR is drawn under the PR it sits on and names its place', async () => {
  const f = await fixture();
  services.loadPRs = async () => [
    { ...f.pr, number: 6, url: 'u6', title: 'Top', branch: 'b', target: 'a' },
    { ...f.pr, number: 5, url: 'u5', title: 'Bottom', branch: 'a', target: 'main' },
  ];
  f.list.refresh(f.cx); await f.done();
  const items = f.tree();
  assert.ok(items.indexOf('Bottom') < items.indexOf('Top'));
  assert.ok(items.includes('1/2') && items.includes('2/2'));
  assert.deepEqual(f.list.list('').map(pr => pr.number), [5, 6]);
});

test('a failing PR names the check that failed, and how many more did', async () => {
  const f = await fixture();
  services.loadPRs = async () => [{ ...f.pr, unresolved: 0, unanswered: 0, failing: ['rspec', 'rubocop'] }];
  f.list.refresh(f.cx); await f.done();
  assert.ok(f.tree().includes('rspec failing +1'));
  f.click('rspec failing +1')();
  assert.deepEqual(f.opened, [[4, 'overview']]);
});
