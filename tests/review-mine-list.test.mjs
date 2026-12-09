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
const services = {};
const binding = (name) => (...args) => services[name](...args);
// Native Herdr modules do not exist on Node's module search path. Resolve only
// these names to virtual ESM modules; the list and its handlers stay intact.
const natives = {
  'gpui-kit': { div: element, svg: path => element().child(path) },
  'gpui-base': { h_flex: element, v_flex: element },
  herdr: { agents: () => [], appHome: () => '/unused', readTextFile: async () => null, run: binding('run'), exec: async () => ({ code: 1 }) },
  './mine.js': { loadPRs: binding('loadPRs'), mergePR: binding('mergePR') },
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
  const pr = { url: 'https://github.com/o/r/pull/4', repo: 'o/r', title: 'Fix', number: 4, target: 'main', head: 'abc',
    activity: '2026-05-01', unresolved: 2, ready: true, status: 'Ready', tone: 'green', failed: true };
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v),
  } });
  Object.assign(services, { loadPRs: async () => [pr], findAgent: async () => null });
  const opened = [], announced = [];
  const panel = { dry: false, open: (p, _cx, view) => opened.push([p.number, view]), badge() {},
    announce: async (p, title, level) => { announced.push([title, level]); } };
  let work;
  const cx = { notify() {}, stop_propagation() {}, spawn(fn) { work = fn(cx); } };
  const list = new MinePRs(panel);
  list.refresh(cx); await work;
  const walk = function* (el) { yield el; for (const part of el.parts ?? []) yield* walk(part); };
  const tree = () => [...walk(element().children(list.body({}, '')))];
  const click = label => {
    const el = tree().find(node => node.parts?.includes(label));
    assert.ok(el && Object.hasOwn(el, 'click'), `Missing enabled ${label} button`);
    return () => el.click({}, cx);
  };
  return { pr, list, cx, click, tree, opened, announced, store, done: () => work };
}

test('opening the conversation clears unread; unresolved threads remain', async () => {
  const f = await fixture();
  assert.ok(f.tree().includes('📩 Unread'));
  f.click('Conversation')();
  assert.deepEqual(f.opened, [[4, 'conversation']]);
  assert.ok(!f.tree().includes('📩 Unread') && f.tree().includes('📩 2 unresolved'));
});

test('cancel and refresh invalidate merge confirmation; only the newly confirmed head merges', async () => {
  const f = await fixture(), heads = [];
  services.mergePR = async p => { heads.push(p.head); return 'Queued'; };
  f.click('Merge…')(); const canceled = f.click('Confirm merge'); f.click('Cancel')(); canceled();
  f.click('Merge…')(); const stale = f.click('Confirm merge');
  services.loadPRs = async () => [{ ...f.pr, head: 'def' }];
  f.list.refresh(f.cx); await f.done(); stale(); assert.deepEqual(heads, []);
  f.click('Merge…')(); assert.ok(f.tree().includes('Merge o/r#4 into main?') && f.tree().includes('Expected head: def'));
  const confirm = f.click('Confirm merge'); confirm(); confirm(); await f.done(); assert.deepEqual(heads, ['def']);
});

test('duplicate clicks start one repair; a cancelled clone pick leaves no message', async () => {
  const f = await fixture(), calls = []; let finish;
  services.repairOrPick = (_pr, kind) => { calls.push(kind); return new Promise(resolve => { finish = resolve; }); };
  const first = f.click('Fix CI'); first(); first();
  finish(null); await f.done();
  assert.deepEqual(calls, ['ci']);
  f.click('Address comments')(); finish('Started pi'); await f.done();
  assert.deepEqual(calls, ['ci', 'comments']);
  assert.ok(f.tree().includes('Started pi'));
});

test('unresolved feedback outranks mergeability; unread activity alone stays in Waiting', async () => {
  const f = await fixture();
  services.loadPRs = async () => [
    { ...f.pr, title: 'Pending', ready: false, failed: false, unresolved: 0 },
    { ...f.pr, title: 'Review feedback', failed: false },
    { ...f.pr, title: 'Broken CI', needsAuthor: true, ready: false, unresolved: 0 },
    { ...f.pr, title: 'Ship this', failed: false, unresolved: 0 },
    { ...f.pr, title: 'Already merged', merged: true },
  ];
  f.list.refresh(f.cx); await f.done();
  const queue = ['Ready to merge · 1', 'Ship this', 'Needs attention · 2', 'Review feedback', 'Broken CI', 'Waiting · 1', 'Pending', '▸ Recently merged · 1'];
  assert.deepEqual(f.tree().filter(item => queue.includes(item)), queue);
  assert.ok(!f.tree().includes('Already merged'));
});

test('idle agents offer task delivery; working agents only offer viewing', async () => {
  const f = await fixture();
  services.findAgent = async () => ({ terminal: 't1', status: 'idle' });
  services.repairOrPick = async (_, kind) => `Sent ${kind} task to t1`;
  f.list.refresh(f.cx); await f.done();
  f.click('Ask agent to fix CI')(); await f.done();
  assert.ok(f.tree().includes('Sent ci task to t1'));
  services.findAgent = async () => ({ terminal: 't1', status: 'working' });
  f.list.refresh(f.cx); await f.done();
  assert.ok(f.tree().includes('View working agent'));
  assert.ok(!f.tree().some(item => ['Fix CI', 'Ask agent to fix CI', 'Address comments', 'Ask agent to address comments'].includes(item)));
});

test('only the pending merge shows progress, and it clears when done', async () => {
  const f = await fixture();
  const spinningButtons = () => f.tree().filter(node => node.parts?.some(child => child.parts?.includes('mods/workspace-chrome/spinner.svg')))
    .map(node => node.parts.find(child => typeof child === 'string'));
  services.mergePR = async () => 'Queued';
  f.click('Merge…')(); f.click('Confirm merge')();
  assert.deepEqual(spinningButtons(), ['Submitting merge…']);
  await f.done(); assert.deepEqual(spinningButtons(), []);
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
