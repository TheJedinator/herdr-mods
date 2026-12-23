import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Draw into plain records: children, ids, attributes and click handlers stay readable.
function element() {
  const el = { parts: [], calls: [], ids: [] };
  const p = new Proxy(el, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === 'child') return (v) => { target.parts.push(v); return p; };
      if (key === 'children') return (v) => { target.parts.push(...v.filter(Boolean)); return p; };
      if (key === 'when') return (on, build) => { if (on) build(p); return p; };
      if (key === 'id') return (v) => { target.ids.push(v); return p; };
      if (key === 'on_click') return (h) => { target.click = h; return p; };
      return (...args) => { target.calls.push([key, args]); return p; };
    },
  });
  return p;
}
const chain = () => element();
const services = { theme: () => new Proxy({}, { get: () => '#123456' }), shared: () => undefined, settings: () => ({ font: 'Mono', font_family: 'Mono', zoom: 1 }), run: () => {} };
const natives = {
  'gpui-kit': { div: element, svg: element, View: class {}, uniform_list: element },
  'gpui-base': {
    v_flex: element, h_flex: element, TextView: { new: chain, markdown: chain }, Textarea: { new: chain },
    TextareaState: { new: () => ({ on() {}, value: () => '', set_value() {}, focus() {} }) },
    Scrollbar: { vertical: chain, horizontal: chain }, ScrollHandle: { new: chain },
    v_virtual_list: (_id, count, _sizes, _key, render) => element().children(render({start: 0, end: count})), VirtualListScrollHandle: { new: chain },
    Popover: { new: () => { const p = element(); p.trigger = (node) => { p.child(node); return p; }; return p; } },
    Popup: { new: (_id, trigger) => element().child(trigger) },
  },
  herdr: Object.fromEntries(['agents', 'appHome', 'checking', 'exec', 'focused', 'hc', 'home', 'knownAgents', 'layout', 'nextCommand', 'notify', 'panes', 'pickFolder', 'props', 'readTextFile', 'run', 'setBadge', 'setShared', 'settings', 'shared', 'spaces', 'terminals', 'theme', 'window']
    .map((name) => [name, (...args) => services[name]?.(...args)])),
  './open.js': { backToQueue: (...args) => globalThis.reviewHeaderBackToQueue(...args) },
};
globalThis.reviewHeaderUI = natives;
const hooks = registerHooks({ resolve(name, ctx, next) {
  const names = natives[name];
  return names ? { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(`export const {${Object.keys(names)}} = globalThis.reviewHeaderUI[${JSON.stringify(name)}]`)}` } : next(name, ctx);
} });
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.reviewHeaderBackToQueue = (r) => { globalThis.reviewHeaderBackToQueue.called = r; };
const { Review } = await import('../mods/review/diff.js');
hooks.deregister();

const cx = { new: Cls => new Cls(), spawn() {}, notify() {}, timer: { every() {}, after() {} } };
const base = { host: 'github.com', repo: 'o/r', number: 4, url: 'https://github.com/o/r/pull/4', clone: '/tmp/r', on: null, title: 'Fix', branch: 'topic', target: 'main' };
const review = (extra = {}) => { services.props = () => ({ review: { ...base, ...extra } }); return new Review({}, cx); };

// A fresh PR whose state arrived: a reviewer by default, the author with `mine`.
function arrived(r, state) {
  r.refs = { head: 'h1', baseRef: 'main' };
  r.pr = { open: true, merged: false, ready: false, head: 'h1', reviewers: [], checks: [], ...state };
  r.detail = { title: 'Fix', author: 'ana', threads: [], description: '' };
  return r;
}
const ids = (el, out = new Set()) => {
  if (Array.isArray(el)) { el.forEach((x) => ids(x, out)); return out; }
  for (const id of el?.ids ?? []) out.add(id);
  for (const part of el?.parts ?? []) ids(part, out);
  return out;
};
const text = (el, out = []) => {
  if (typeof el === 'string') out.push(el);
  for (const part of el?.parts ?? []) text(part, out);
  return out;
};

test('a request lands on Overview, Files or Threads; legacy conversation is Threads and plain is Files', () => {
  for (const [view, expected] of [['overview','overview'], ['files','files'], ['threads','threads'], ['unresolved','threads'], ['conversation','threads'], [undefined,'files']]) {
    assert.equal(review({view}).view_, expected);
  }
});

test('existing github.com drafts keep their key; enterprise PRs with the same number stay separate', () => {
  const original = review(), enterprise = review({host: 'other.ghe.com'});
  assert.equal(original.draftKey, 'review.drafts.o/r#4');
  assert.notEqual(original.draftKey, enterprise.draftKey);
  assert.notEqual(original.detailKey, enterprise.detailKey);
});

test('the header is two rows: identity then tabs, with the tools behind ⋯', () => {
  const r = arrived(review(), { reviewers: [{ login: 'bo', state: 'REQUESTED' }] });
  const root = r.render(cx);
  assert.ok(text(root).includes('o/r#4'), 'the header names the PR repo');
  assert.equal(root.parts.filter(Boolean).length, 3, 'identity, tabs, body');
  const shown = ids(root);
  assert.ok(shown.has('rv-view-overview') && shown.has('rv-view-files') && shown.has('rv-view-threads'));
  assert.ok(!shown.has('rv-unresolved'), 'no second unresolved control beside the tabs');
  assert.ok(shown.has('rv-more-trigger'), 'occasional tools live in ⋯ at every width');
  assert.ok(shown.has('rv-submit-trigger'), 'the review preflight is in row one');
  for (const id of ['rv-web', 'rv-claude', 'rv-checkout']) assert.ok(!shown.has(id), `${id} is not a header row control`);
});

test('a reviewer goes directly to preflight; secondary tools stay in ⋯', () => {
  const r = arrived(review(), {});
  const shown = ids(r.render(cx));
  assert.ok(shown.has('rv-submit-trigger'));
  const tools = ids(r.extraTools(r.pal ? new Proxy({}, { get: () => '#123456' }) : {}));
  assert.ok(tools.has('rv-checkout') && tools.has('rv-web') && tools.has('rv-claude'));
});

test('an author with open feedback sees the conversation before a merge offer', () => {
  const r = arrived(review(), {mine:true, ready:true});
  r.threads = [{resolved:false}];
  assert.ok(ids(r.render(cx)).has('rv-read-feedback'));
  assert.ok(!ids(r.render(cx)).has('rv-merge'));
});

test('a merged PR has no review or merge action; its cleanup lives in ⋯', () => {
  const r = arrived(review(), { mine: true, merged: true, open: false });
  const shown = ids(r.render(cx));
  for (const id of ['rv-submit-trigger', 'rv-merge', 'rv-merge-go']) assert.ok(!shown.has(id), `${id} is gone`);
  const r2 = arrived(review(), { mine: true, merged: true, open: false });
  r2.local = '/w';
  const tools = ids(r2.extraTools({}));
  assert.ok(tools.has('rv-cleanup'));
});

test('narrow drops the identity details and gives the guide the body instead of a column', () => {
  const wide = arrived(review(), {}), narrow = arrived(review(), {});
  wide.paneWidth = 1400; narrow.paneWidth = 640;
  assert.deepEqual(text(wide.identityRow(new Proxy({}, { get: () => '#123456' }))).filter((s) => s.includes('topic')), ['ana · topic → main']);
  assert.deepEqual(text(narrow.identityRow(new Proxy({}, { get: () => '#123456' }))).filter((s) => s.includes('topic')), []);
  assert.ok(text(narrow.render(cx)).includes('o/r#4'), 'the repo stays in the narrow header');
  assert.ok(ids(narrow.render(cx)).has('rv-view-files'), 'tabs survive the narrow layout');
  narrow.showGuide = true; narrow.guide = { state: 'none' };
  const panel = narrow.guidePanel(new Proxy({}, { get: () => '#123456' }), true);
  assert.ok(!panel.calls.some(([k, a]) => k === 'w' && a[0] === 380), 'the narrow guide is not a 380px column');
  assert.ok(ids(narrow.render(cx)).has('rv-guide-panel'));
});

test('Back to queue shows when a source tab is recorded, and calls the helper', () => {
  const r = arrived(review(), {});
  services.shared = (k) => (k === `review.origin:${base.url.toLowerCase()}` ? 'tab-1' : undefined);
  const shown = ids(r.extraTools({}));
  assert.ok(shown.has('rv-queue'), 'a recorded source tab offers the way back');
  const walk = (el) => (Array.isArray(el) ? el.map(walk).find(Boolean) : (el?.ids ?? []).includes('rv-queue') ? el : (el?.parts ?? []).map(walk).find(Boolean));
  walk(r.extraTools({})).click({}, cx);
  assert.deepEqual(globalThis.reviewHeaderBackToQueue.called, r.r);
  services.shared = () => undefined;
  assert.ok(!ids(arrived(review(), {}).extraTools({})).has('rv-queue'), 'no source tab, no way back');
});

test('a narrow pane devotes its width to the diff until a file is requested', () => {
  const r = arrived(review(), {}); r.paneWidth = 640;
  assert.ok(ids(r.render(cx)).has('rv-pick-file'));
  assert.ok(!ids(r.render(cx)).has('rv-files'));
  r.showFileList = true;
  assert.ok(ids(r.render(cx)).has('rv-files'));
  assert.ok(ids(r.render(cx)).has('rv-close-files'));
  r.open = 'app.js'; r.pick('app.js', cx);
  assert.ok(ids(r.render(cx)).has('rv-pick-file'));
});

test('Files expands current unresolved threads at their actual diff row without selecting it', () => {
  const r = arrived(review(), {}), t = services.theme();
  r.open = 'app.js'; r.head = r.refs.head;
  r.rows = [{kind:'-',old:7}, {kind:'+',new:7}, {kind:' ',old:8,new:9}];
  const thread = (id, side, line, extra) => ({id, side, line, path:r.open, notes:[{author:'Sam',body:id}], ...extra});
  r.threads = [thread('removed','old',7), thread('added','new',7), thread('second','new',7),
    thread('context','old',8), thread('resolved','new',7,{resolved:true}), thread('obsolete','new',7,{outdated:true}),
    thread('other','new',7,{path:'other.js'}), thread('missing','new',999)];
  const drawn = () => r.diffList(t, r.marks()).parts.map(row => [...ids(row)].filter(id => id.startsWith('rv-open-')));
  const expected = [['rv-open-removed'], ['rv-open-added','rv-open-second'], ['rv-open-context']];
  assert.deepEqual(drawn(), expected);
  assert.equal(r.sel, null);
  r.sel = {from:2,to:2};
  assert.deepEqual(drawn(), [expected[0], expected[1], [], []]);
  assert.deepEqual(r.selectedThreads().map(th => th.id), ['context']);
  r.sel = null; r.commit = 'one-commit'; assert.deepEqual(drawn(), [[],[],[]]);
  r.commit = null; r.head = 'older'; assert.deepEqual(drawn(), [[],[],[]]);
  r.head = r.refs.head; r.threads = r.threads.map(th => ({...th,resolved:true}));
  assert.deepEqual(drawn(), [[],[],[]]);
});
