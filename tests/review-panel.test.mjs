import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';

// Record text and click handlers; leave all decisions to the panel.
const ids = new WeakMap();
function element() {
  const parts = [];
  const e = new Proxy({ parts,
    child(value) { parts.push(value); return e; },
    children(values) { parts.push(...values); return e; },
    when(on, build) { if (on) build(e); return e; },
    on_click(handler) { e.click = handler; return e; },
    on_key_down(handler) { e.key = handler; return e; },
    track_scroll(handle) { e.scroller = handle; return e; },
    on_open_change(fn) { e.change = fn; return e; },
    id(value) { ids.set(e, value); return e; },
  }, { get: (target, key) => key in target ? target[key] : () => e });
  return e;
}
const services = {};
const binding = (name) => (...args) => services[name](...args);
const natives = {
  'gpui-kit': { div: element, svg: path => element().child(path) },
  'gpui-base': { h_flex: element, v_flex: element, Input: { new: () => element() },
    InputState: { new: () => ({
      value: () => store.input ?? '', set_value: (v) => { store.input = v; },
      on: (event, fn) => { store.handlers[event] = fn; },
    }) },
    Scrollbar: { vertical: () => element() },
    ScrollHandle: { new: () => ({ scroll_to_item: (i) => store.revealed.push(i) }) },
    Popover: { new: () => ({ open() { return this; }, on_open_change() { return this; }, trigger() { return this; }, content() { return this; } }) } },
  herdr: { focused: () => services.focus?.() ?? null, spaces: () => services.spaces?.() ?? [], panes: () => services.panes ?? [], theme: () => new Proxy({}, { get: () => '#000' }),
    layout: () => ({}),
    run: binding('run'), shared: binding('shared'), setShared: binding('setShared'), notify: binding('notify'),
    setBadge: binding('setBadge'), window: () => ({ visible: true }), checking: () => false },
  './lib.js': { repoAt: binding('repoAt'), msg: e => String(e), ago: () => '1d',
    matcher: (q) => (r) => !q || String(r.title).toLowerCase().includes(q.toLowerCase()), prFields: () => '',
    prRef: (text, { repo }) => { const n = /^#?(\d+)$/.exec(text.trim())?.[1]; return n && repo ? `https://github.com/${repo.repo}/pull/${n}` : null; } },
  './hosting.js': { queue: binding('queue'), search: binding('search'), teamMembers: async () => new Set(['me']) },
  './open.js': { openCommand: (url, view = 'resume') => `open-${view}:${url}` },
  './config.js': { reviewScope: binding('reviewScope'), POLL_MS: 60000 },
  './filters.js': { parse: binding('parse'), rewrite: () => '', PICKERS: [], PEOPLE: [], picked: () => null, hasToken: () => false, toggle: () => '' },
  './mine-list.js': { MinePRs: class { constructor() { this.rows = []; } tick() {} refresh() {} list() { return []; } body() {} } },
  './clones.js': { cloneFor: async () => null, prefetch: async () => {} },
};
const store = { handlers: {}, revealed: [], input: '' };
const memory = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v),
} });
globalThis.panelTestModules = natives;
const hooks = registerHooks({ resolve(name, ctx, next) {
  return Object.hasOwn(natives, name)
    ? { url: `data:text/javascript,${encodeURIComponent(`export const {${Object.keys(natives[name])}} = globalThis.panelTestModules[${JSON.stringify(name)}]`)}`, shortCircuit: true }
    : next(name, ctx);
} });
const { Panel } = await import('../mods/review/panel.js');
hooks.deregister();

const find = (node, hit) => { if (hit(node)) return node; for (const p of node.parts ?? []) { const found = find(p, hit); if (found) return found; } return null; };
const row = (repo, number, why, extra = {}) => ({ repo, number, title: `PR ${number}`, branch: `branch-${number}`, url: `https://github.com/${repo}/pull/${number}`,
  author: 'me', why, ci: null, unresolved: 0, add: 3, del: 1, updated: 1, ...extra });

function fixture() {
  for (const k of memory.keys()) memory.delete(k);
  store.input = ''; store.revealed = []; store.handlers = {};
  const prs = [row('o/a', 1, 'you'), row('o/b', 2, 'payments'), row('o/c', 3, 'you', { unresolved: 2 }), row('o/a', 4, 'payments'),
    row('o/d', 5, 'payments', { author: 'stranger' })];
  let work = [];
  const cx = { notify() {}, stop_propagation() {}, spawn(fn) { work.push(fn(cx)); },
    timer: { every() {}, after: (ms, fn) => { if (ms === 0) work.push(Promise.resolve(fn(cx))); return { cancel() {} }; } } };
  const view = { handle: {} };
  const panel = new Panel(view, cx);
  services.reviewScope = async () => ({ org: 'acme', teams: ['acme/payments'] });
  services.queue = async () => prs;
  services.search = async (_repo, quals) => prs.filter(p => quals.includes(`author:${p.author}`));
  services.repoAt = async () => ({ repo: 'o/a', name: 'a' });
  services.shared = () => []; services.run = () => {}; services.setShared = () => {};
  services.notify = () => {}; services.setBadge = () => {};
  services.parse = (text) => {
    const quals = [], words = [];
    for (const tok of text.split(/\s+/).filter(Boolean)) (tok.includes(':') ? quals : words).push(tok);
    return { quals, words: words.join(' ') };
  };
  const text = (el, out = []) => { if (typeof el === 'string') out.push(el); for (const p of el.parts ?? []) text(p, out); return out; };
  const render = () => { const el = panel.render(cx); return { el, words: text(el) }; };
  return { panel, cx, render, prs, settle: async () => { while (work.length) { const batch = work; work = []; for (const w of batch) await w; } } };
}

test('Reviewing sorts requests by what they ask of me: named, teammates, then folded code-owner asks', async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  const { words } = f.render();
  const heads = words.filter(w => ['Asked of you', 'Teammates', 'Code owners'].includes(w));
  assert.deepEqual(heads, ['Asked of you', 'Teammates', 'Code owners']);
  assert.ok(!words.includes('PR 5'), 'a folded group draws its count, not its rows');
});

test('a folded group opens on click, stays open after a rebuild, and the keyboard then reaches it', async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  assert.ok(!f.panel.list().some(r => r.number === 5));
  find(f.render().el, (n) => ids.get(n) === 'rq-group-owners').click({}, f.cx);
  assert.ok(f.render().words.includes('PR 5'));
  assert.ok(f.panel.list().some(r => r.number === 5));
  const again = new Panel({ handle: {} }, f.cx);
  assert.ok(again.unfolded.has('owners'));
});

test('each row names its author and size, and the segment counts only what waits on me', async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  const { words } = f.render();
  for (const want of ['me', 'o/a', '#1', '+3 −1', '1d']) assert.ok(words.includes(want), `missing ${want}`);
  assert.ok(words.includes('To review 4'), 'the folded code-owner request is not counted');
  f.panel.repo = null;
  f.panel.rows = f.prs.filter(r => r.why === 'you');
  assert.ok(f.render().words.includes('o/a'), 'across repos, each row names its full repo');
});

test('the selected PR and its scroll position come back after the panel is rebuilt', async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  store.revealed.length = 0;
  const keys = f.render().el;
  keys.key({ key: 'down' }, f.cx);
  assert.equal(f.panel.sel, 'o/a#1', 'the first arrow lands on the first row');
  keys.key({ key: 'down' }, f.cx);
  keys.key({ key: 'down' }, f.cx);
  assert.equal(f.panel.sel, 'o/b#2');
  memory.set('review.segment', 'reviewing');
  const again = new Panel({ handle: {} }, f.cx);
  again.seg = 'reviewing'; again.rows = f.prs; again.loaded = true; again.scope = { org: 'acme' };
  const words = [];
  const text = (el) => { if (typeof el === 'string') words.push(el); for (const p of el.parts ?? []) text(p); };
  const el = again.render(f.cx); text(el);
  assert.equal(again.sel, 'o/b#2');
  assert.ok(words.includes('PR 2'));
  const list = find(el, (n) => ids.get(n) === 'rq-list');
  assert.deepEqual(store.revealed, [list.parts.indexOf(find(el, (n) => ids.get(n) === 'rq-o/b-2'))]);
  el.key({ key: 'enter' }, f.cx);
  assert.equal(again.current().number, 2);
});

test('the first arrow selects a row, and Enter opens it', async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  const opened = [];
  f.panel.open = (pr, _cx, view) => opened.push([pr.number, view]);
  const el = f.render().el;
  el.key({ key: 'up' }, f.cx);
  assert.equal(f.panel.sel, 'o/a#1');
  el.key({ key: 'down' }, f.cx);
  assert.equal(f.panel.sel, 'o/c#3');
  el.key({ key: 'down' }, f.cx);
  assert.equal(f.panel.sel, 'o/b#2', 'the keyboard follows the drawing order across groups');
  el.key({ key: 'enter' }, f.cx);
  assert.deepEqual(opened, [[2, undefined]]);
});

test('a new filter clears the selection instead of pointing at a hidden row', async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  const keys = f.render().el;
  keys.key({ key: 'down' }, f.cx);
  keys.key({ key: 'down' }, f.cx);
  keys.key({ key: 'down' }, f.cx);
  assert.equal(f.panel.sel, 'o/b#2');
  f.panel.typed('nothing matches this', f.cx);
  assert.equal(f.panel.sel, null);
  assert.equal(memory.get('review.sel'), '{}');
});

test('a scope change clears the selection', async () => {
  const f = fixture();
  services.focus = () => ({ space: 's', tab: 't', cwd: '/x' });
  services.spaces = () => [{ id: 's', folder: '/x' }];
  f.render(); await f.settle();
  assert.equal(f.panel.repo?.repo, 'o/a');
  f.panel.pick(f.prs[0]);
  assert.equal(f.panel.sel, 'o/a#1');
  services.repoAt = async () => ({ repo: 'o/z', name: 'z' });
  services.focus = () => ({ space: 's', tab: 't', cwd: '/z' });
  f.render(); await f.settle();
  assert.equal(f.panel.repo?.repo, 'o/z');
  assert.equal(f.panel.sel, null);
});

test('unresolved threads are the one actionable reason and they open the conversation', async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  const el = f.render().el;
  const opened = [];
  f.panel.open = (pr, _cx, view) => opened.push([pr.number, view]);
  const badge = find(el, (n) => ids.get(n)?.startsWith('rq-unresolved-'));
  assert.ok(badge);
  assert.ok(ids.get(badge).endsWith('-3'), 'only #3 has unresolved threads');
  badge.click({}, f.cx);
  assert.deepEqual(opened, [[3, 'unresolved']]);
});

test('a typed number that no row carries opens that PR in this repo; a listed one opens its row', async () => {
  const f = fixture();
  services.focus = () => ({ space: 's', tab: 't', cwd: '/x' });
  services.spaces = () => [{ id: 's', folder: '/x' }];
  f.render(); await f.settle();
  f.panel.seg = 'reviewing'; f.panel.typed('', f.cx);
  const ran = [], opened = [];
  services.run = (c) => ran.push(c);
  f.panel.open = (pr) => opened.push(pr.number);
  f.panel.setText('#77', f.cx);
  assert.ok(f.render().words.includes('o/a#77'), 'the jump row names the PR it opens');
  f.panel.submit(f.cx);
  assert.deepEqual(ran, ['open-resume:https://github.com/o/a/pull/77']);
  f.panel.setText('3', f.cx);
  f.panel.submit(f.cx);
  assert.deepEqual(opened, [3]);
});

test('This repo lists the shown repo\'s open PRs from a search, drafts and bots folded', async () => {
  const f = fixture();
  services.focus = () => ({ space: 's', tab: 't', cwd: '/x' });
  services.spaces = () => [{ id: 's', folder: '/x' }];
  services.search = async (repo, quals) => { assert.equal(repo.repo, 'o/a'); assert.deepEqual(quals, []);
    return [row('o/a', 8, null, { author: 'x' }), row('o/a', 9, null, { draft: true }), row('o/a', 10, null, { bot: true })]; };
  f.render(); await f.settle();
  f.panel.switchSeg('repo', f.cx); await f.settle();
  const { words } = f.render();
  assert.deepEqual(words.filter(w => ['Open', 'Too big', 'Drafts', 'Bots'].includes(w)), ['Open', 'Drafts', 'Bots']);
  assert.ok(words.includes('PR 8') && !words.includes('PR 9'));
  services.search = async () => [row('o/a', 11, null, { add: 900, del: 200 })];
  f.panel.switchSeg('reviewing', f.cx); await f.settle();
  f.panel.switchSeg('repo', f.cx); await f.settle();
  const big = f.render().words;
  assert.ok(big.includes('Too big') && !big.includes('PR 11'));
  find(f.render().el, (n) => ids.get(n) === 'rq-group-repo-big').click({}, f.cx);
  assert.ok(f.render().words.includes('PR 11'));
  f.panel.switchSeg('reviewing', f.cx); await f.settle();
  assert.ok(f.render().words.includes('Asked of you'), 'review requests come back after browsing');
});
