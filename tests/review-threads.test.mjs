import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Draw into plain records: every element keeps its children, text and click handler.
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
let served;
globalThis.reviewThreadsUI = {
  div: element, v_flex: element, h_flex: element, Textarea: { new: () => element() },
  TextView: { markdown: (_id, text) => element().child(text) }, Popover: { new: () => element() },
  exec: async (_bin, args) => {
    if (args[0] === '--version') return { code: 0, stdout: 'gh version', stderr: '' };
    if (args.includes('user')) return { code: 0, stdout: 'me\n', stderr: '' };
    const vars = {};
    for (let i = 0; i < args.length; i++) if (args[i] === '-f' || args[i] === '-F') {
      const arg = args[++i], eq = arg.indexOf('=');
      vars[arg.slice(0, eq)] = arg.slice(eq + 1);
    }
    return { code: 0, stdout: JSON.stringify(served(vars.query, vars)), stderr: '' };
  },
};
const natives = { 'gpui-kit': ['div'], 'gpui-base': ['v_flex', 'h_flex', 'Textarea', 'TextView', 'Popover'], herdr: ['exec'] };
const hooks = registerHooks({ resolve(name, ctx, next) {
  return Object.hasOwn(natives, name)
    ? { shortCircuit: true, url: `data:text/javascript,export const {${natives[name]}} = globalThis.reviewThreadsUI` }
    : next(name, ctx);
} });
const { applyThreads, openThreads, conversation, overview } = await import('../mods/review/threads.js');
const { preview } = await import('../mods/review/blocks.js');
const { detail } = await import('../mods/review/hosting.js');
hooks.deregister();

function store() {
  const map = new Map();
  globalThis.localStorage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  return map;
}
const t = {};
const NOW = Date.now(), MIN = 60000;
// The Review fields threads.js reads; `button` stands in for the view's button builder.
const review = (extra = {}) => ({
  r: { url: 'https://github.com/o/r/pull/7', repo: 'o/r', number: 7, host: 'github.com' },
  view_: 'threads', threadFilter: 'all', expandedId: null, replyToId: null, menuId: null,
  detail: null, threads: [], general: [], folds: new Map(), parsed: new Map(), busy: null,
  fresh: null, order: null, baseline: null, pendingExpand: false,
  // A real button: the label, and the handler it was built with.
  button: (_t, _id, label, click) => { const el = element().child(label); el.click = () => click({ notify() {} }); return el; },
  openThreads: (u, cx) => openThreads(extra.r ?? r, u, cx),
  resolveThread() {}, goTo() {}, replyThread() {}, generalComment() {},
  convReply: { focus() {} }, convComment: {}, ...extra,
});
const thread = (id, at, body = 'finding', extra = {}) => ({
  id, inline: true, path: 'src/a.js', line: 3, side: 'new', resolvable: true, resolved: false, url: `https://github.com/o/r/pull/7#${id}`,
  notes: [{ author: 'compass', body, at }], ...extra,
});
const count = (el, text, out = []) => {
  if (el === text) out.push(el);
  for (const part of el?.parts ?? []) count(part, text, out);
  return out;
};

test('a preview shows the original finding without bot metadata, in one line', () => {
  const body = 'Placeholder text in the box\n\n<!-- prior_findings:W10= -->\n<!-- compass-context:YWJj -->\n\nmore `code` here';
  assert.equal(preview(body), 'Placeholder text in the box more `code` here');
  assert.match(preview('x'.repeat(400), 20), /^x{19}…$/);
});

test('unresolved requested before the detail loads expands the first unresolved thread when it arrives', () => {
  store();
  const r = review();
  r.openThreads = (u, cx) => openThreads(r, u, cx);
  openThreads(r, true);
  assert.equal(r.view_, 'threads');
  assert.equal(r.pendingExpand, true);
  applyThreads(r, { threads: [thread('A', 100, 'x', { resolved: true }), thread('B', 200), thread('C', 300)] });
  assert.equal(r.expandedId, 'C');
  assert.equal(r.threadFilter, 'unresolved');
});

test('opening unresolved with the detail already loaded expands at once', () => {
  store();
  const r = review();
  const at = new Date(NOW - MIN).toISOString();
  applyThreads(r, { threads: [thread('A', NOW - 5 * MIN), thread('B', NOW - MIN)] });
  openThreads(r, true);
  assert.equal(r.expandedId, 'B');
  assert.equal(localStorage.getItem('review.thread:https://github.com/o/r/pull/7:B'), at.replace(/\.\d{3}Z$/, 'Z'));
});

test('a poll while reading keeps the order and queues a count; Show releases it', () => {
  store();
  const r = review();
  applyThreads(r, { threads: [thread('A', NOW - 9 * MIN, 'ROW-A'), thread('B', NOW - 8 * MIN, 'ROW-B')] });
  // Rows are titled "<author>: <first body>", so the row order reads from those texts.
  const order = (el) => { const out = []; const walk = (n) => { if (typeof n === 'string') { const m = /ROW-([AB])/.exec(n); if (m) out.push(m[1]); } for (const p of n?.parts ?? []) walk(p); }; walk(el); return out; };
  assert.deepEqual(order(conversation(r, t)), ['B', 'A']); // latest reply first
  // A new reply in A: no reorder until Show.
  applyThreads(r, { threads: [thread('A', NOW - MIN, 'ROW-A'), thread('B', NOW - 8 * MIN, 'ROW-B')] }, null, { poll: true });
  assert.equal(r.fresh, 1);
  assert.deepEqual(order(conversation(r, t)), ['B', 'A']);
  const bar = conversation(r, t);
  assert.ok(count(bar, '1 new since you opened this').length === 1);
  const show = []; const walk = (n) => { if (Object.hasOwn(n ?? {}, 'click') && n.parts?.includes?.('Show')) show.push(n); for (const p of n?.parts ?? []) walk(p); }; walk(bar);
  assert.equal(show.length, 1);
  show[0].click({}, { notify() {} });
  assert.deepEqual(order(conversation(r, t)), ['A', 'B']);
});

test('reading an older thread never marks the PR past a newer unread one', () => {
  store();
  const r = review();
  const older = Math.floor((NOW - 9 * MIN) / 1000) * 1000, newer = Math.floor((NOW - 5 * MIN) / 1000) * 1000;
  applyThreads(r, { threads: [thread('A', older), thread('B', newer)] });
  // Nothing read yet: Mine's own watermark stands.
  assert.equal(localStorage.getItem('review.seen:https://github.com/o/r/pull/7'), null);
  // Expanding A reads only A.
  r.expandedId = 'A';
  applyThreads(r, { threads: [thread('A', older), thread('B', newer)] }, null, { poll: true });
  const seen = localStorage.getItem('review.seen:https://github.com/o/r/pull/7');
  assert.ok(seen && Date.parse(seen) < newer, `watermark ${seen} must stay below the unread thread`);
  // Reading B lifts it to the last activity.
  r.expandedId = 'B';
  applyThreads(r, { threads: [thread('A', older), thread('B', newer)] });
  assert.equal(Date.parse(localStorage.getItem('review.seen:https://github.com/o/r/pull/7')), newer);
});

test('a thread expanded while Files is shown is not marked read', () => {
  store();
  const r = review();
  r.view_ = 'files'; r.expandedId = 'A';
  applyThreads(r, { threads: [thread('A', NOW - 5 * MIN)] });
  assert.equal(localStorage.getItem('review.thread:https://github.com/o/r/pull/7:A'), null);
  assert.equal(localStorage.getItem('review.seen:https://github.com/o/r/pull/7'), null);
});

test('the list row shows the original finding, its place, replies, and a new-reply mark', () => {
  store();
  const r = review();
  applyThreads(r, { threads: [thread('A', NOW - 40 * MIN, 'the original finding')] });
  localStorage.setItem('review.thread:https://github.com/o/r/pull/7:A', new Date(NOW - 40 * MIN).toISOString());
  applyThreads(r, { threads: [thread('A', NOW - 40 * MIN, 'the original finding', { notes: [{ author: 'compass', body: 'the original finding', at: NOW - 40 * MIN }, { author: 'dev', body: 'fixed', at: NOW - 5 * MIN }] })] });
  const view = conversation(r, t);
  assert.ok(count(view, 'the original finding').length > 0, 'original finding is the title');
  assert.ok(count(view, 'src/a.js:3 · 1 reply').length === 1);
  assert.ok(count(view, 'New reply · 5m').length === 1);
  assert.ok(count(view, 'Unresolved').length === 1);
});

test('All lists general comments and reviews too; Unresolved keeps only open threads', () => {
  store();
  const r = review();
  const reviewNote = { id: 'R1', inline: false, general: true, path: null, line: null, resolvable: false, resolved: false, url: null, notes: [{ author: 'dev', body: '', at: NOW - MIN, decision: 'approved' }] };
  applyThreads(r, { threads: [thread('A', NOW - 5 * MIN), reviewNote] });
  const all = conversation(r, t);
  assert.ok(count(all, 'General').length === 1);
  assert.ok(count(all, 'dev approved').length === 1);
  r.threadFilter = 'unresolved';
  const open = conversation(r, t);
  assert.ok(count(open, 'General').length === 0);
  assert.ok(count(open, 'src/a.js:3').length === 1);
});

test('Overview shows the description and the comment box, not the thread list', () => {
  store();
  const r = review();
  applyThreads(r, { threads: [thread('A', NOW - 5 * MIN)], title: 'T', description: 'body text' });
  const view = overview(r, t);
  assert.ok(count(view, 'body text').length === 1);
  assert.ok(count(view, 'CONVERSATION').length === 0);
});

test('detail reads stable ids, decision-only reviews and every reply page', async () => {
  store();
  const page = (nodes, endCursor = null) => ({ nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } });
  const pr = { id: 'PR7', title: 'T', body: 'desc', state: 'OPEN', isDraft: false, updatedAt: '2026-05-01T00:00:00Z', viewerDidAuthor: false,
    author: { login: 'dev' }, latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'me' } }] } };
  served = (query, vars) => {
    if (query.includes('reviewThreads')) return { data: { repository: { pullRequest: { reviewThreads: page([{ id: 'TH1', path: 'a.js', line: 2, diffSide: 'RIGHT', isResolved: false, isOutdated: false,
      comments: page([{ author: { login: 'compass' }, body: 'fix', createdAt: '2026-01-01T00:00:00Z', lastEditedAt: null, url: 'u1' }], 'c1') }], null) } } } };
    if (query.includes('node(id')) return { data: { node: { comments: page([{ author: { login: 'dev' }, body: 'done', createdAt: '2026-03-01T00:00:00Z', lastEditedAt: '2026-03-02T00:00:00Z', url: 'u2' }]) } } };
    if (vars.after) return { data: { node: { comments: page([]) } } };
    return { data: { repository: { pullRequest: { ...pr,
      comments: page([{ id: 'C1', body: 'hi', createdAt: '2026-02-01T00:00:00Z', lastEditedAt: null, url: 'c', author: { login: 'dev' } }]),
      reviews: page([{ id: 'R1', state: 'APPROVED', body: '', submittedAt: '2026-02-02T00:00:00Z', lastEditedAt: null, url: 'r', author: { login: 'me' } }]) } } } };
  };
  const d = await detail({ host: 'github.com', repo: 'o/r', on: null }, 7);
  assert.equal(d.updated, Date.parse('2026-05-01T00:00:00Z'));
  const inline = d.threads.find((x) => x.inline);
  assert.equal(inline.id, 'TH1');
  assert.deepEqual(inline.notes.map((n) => [n.author, n.body, n.at]), [['compass', 'fix', 1767225600000], ['dev', 'done', 1772323200000]]);
  const decision = d.threads.find((x) => x.id === 'R1');
  assert.equal(decision.notes[0].decision, 'approved');
  assert.equal(decision.notes[0].body, '');
  assert.equal(d.threads.find((x) => x.id === 'C1').notes[0].body, 'hi');
});
