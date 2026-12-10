import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

let source, spaces, panes, saved, calls;
const bridge = globalThis.reviewOpening = {
  spaces: () => spaces, panes: () => panes, focused: () => source,
  layout: () => ({ children: [{ id: 'prs', content: { mod: 'review' } }] }),
  shared: k => saved.get(k), setShared: (k, v) => saved.set(k, v), run: (...args) => calls.push(args),
  exec: async () => { throw new Error('No checkout in fixture'); },
};
const hook = registerHooks({ resolve(id, context, next) {
  return id === 'herdr' ? { shortCircuit: true, url: `data:text/javascript,export const {${Object.keys(bridge)}}=globalThis.reviewOpening` } : next(id, context);
} });
const { openCommand, openRequest, registerTab, backToQueue } = await import('../mods/review/open.js');
hook.deregister();
const click = (url, view) => openRequest(openCommand(url, view).slice('review.'.length));
const url = 'https://github.com/Owner/API/pull/42';
function setup() {
  source = { space: 's1', tab: 'origin' }; spaces = [{ id: 's1', tabs: [{ id: 'origin', name: 'shell' }] }];
  panes = []; calls = []; saved = new Map(); globalThis.localStorage = { getItem: () => null };
}
test('same PR number and repository basename on different owners or hosts opens a new review in the source space', async () => {
  setup();
  spaces.push({id: 's2', tabs: [{id: 'other', name: 'other/api#42'}, {id: 'enterprise', name: 'acme.ghe.com/owner/api#42'}, {id: 'shell', name: 'owner/api#42'}]});
  panes = [{mod: 'review', tab: 'other'}, {mod: 'review', tab: 'enterprise'}];
  await click(url);
  const [[cmd, args]] = calls;
  assert.equal(cmd, 'tab.new'); assert.equal(args.space, 's1'); assert.equal(args.props.review.url, url);
  assert.equal(args.props.review.title, 'Owner/API#42');
  assert.equal(saved.get(`review.origin:${url.toLowerCase()}`), 'origin');
});
test('resume preserves the view; an explicit unresolved request reaches the same tab after a rename', async () => {
  setup();
  spaces.push({id: 's2', tabs: [{id: 'work', name: 'Renamed'}]}); panes = [{pane: 'p1', tab: 'work', mod: 'review'}];
  registerTab({url, repo:'Owner/API', number:42, host:'github.com'}, 'p1');
  await click(url); assert.deepEqual(calls, [['tab.select', {id: 'work'}]]); assert.equal(saved.has('review.show'), false);
  await click(url, 'unresolved'); assert.equal(saved.get('review.show').view, 'unresolved');
  calls.length = 0; backToQueue({url});
  assert.deepEqual(calls, [['tab.select',{id:'origin'}], ['layout.select',{stack:'panel-body',child:'prs'}], ['layout.show',{id:'panel'}]]);
});
test('a closed review tab is never selected and invalid URLs never navigate', async () => {
  setup(); saved.set(`review.tab:${url.toLowerCase()}`, 'closed'); await click(url);
  assert.equal(calls[0][0], 'tab.new'); calls.length = 0;
  await assert.rejects(click('https://github.com/owner/api/issues/42'), /Not a pull request/); assert.deepEqual(calls, []);
});
