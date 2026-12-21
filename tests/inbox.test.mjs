import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invocation, fromText, parseOutput } from '../mods/inbox-status/llm.js';
import { slackPrompt, emptyState, merge, apply, publish } from '../mods/inbox-status/slack.js';
import { withDefaults, patch, inHours } from '../mods/inbox-status/settings.js';
import { ciState, snippet } from '../mods/inbox-status/github.js';
import { finish, isDismissed, agentItems, githubItems, slackItems, inboxItems, counts, signature, isSnoozed, visibleItems } from '../mods/inbox/items.js';

test('yukon driver: archived, json, auto, model, optional agent, no prompt on argv', () => {
  const { bin, args } = invocation({ harness: 'yukon', model: 'ws-llm-gateway/deepseek', agent: 'inbox' });
  assert.equal(bin, 'yukon');
  assert.deepEqual(args, ['run', '--archived', '--format', 'json', '--auto', '--model', 'ws-llm-gateway/deepseek', '--agent', 'inbox']);
});

test('pi driver: provider and model split, MCPLocker tools only, no session', () => {
  const { bin, args } = invocation({ harness: 'pi', model: 'litellm/fireworks-deepseek-v4.1-flash-1214' });
  assert.equal(bin, 'pi');
  assert.ok(args.includes('--no-session'));
  assert.ok(args.includes('--no-context-files'));
  assert.deepEqual(args.slice(args.indexOf('--provider'), args.indexOf('--provider') + 4), ['--provider', 'litellm', '--model', 'fireworks-deepseek-v4.1-flash-1214']);
  assert.equal(args[args.indexOf('--tools') + 1], 'mcplocker_search_tools,mcplocker_invoke_tool');
  assert.equal(args.at(-1), 'mcplocker_search_tools,mcplocker_invoke_tool');
});

test('unknown harness fails clearly', () => {
  assert.throws(() => invocation({ harness: 'nope' }), /unknown harness "nope"/);
});

test('fromText accepts bare JSON, fenced JSON or JSON inside prose', () => {
  assert.deepEqual(fromText('{"ok":true}'), { ok: true });
  assert.deepEqual(fromText('```json\n{"ok":1}\n```'), { ok: 1 });
  assert.deepEqual(fromText('here you go: {"items":[]} thanks'), { items: [] });
  assert.throws(() => fromText('not json'), /not JSON/);
});

test('yukon output: last message text only, across tool steps', () => {
  const out = [
    { type: 'step_start' },
    { type: 'text', part: { messageID: 'm1', text: 'thinking out loud' } },
    { type: 'step_finish', part: { messageID: 'm1' } },
    { type: 'text', part: { messageID: 'm2', text: '{"items":[' } },
    { type: 'text', part: { messageID: 'm2', text: ']}' } },
  ].map((x) => JSON.stringify(x)).join('\n');
  assert.deepEqual(parseOutput('yukon', out), { items: [] });
});

test('pi output: takes the last assistant message_end text', () => {
  const out = [
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '{"a":1}' }] } },
    { type: 'turn_end' },
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '{"a":2}' }] } },
  ].map((x) => JSON.stringify(x)).join('\n');
  assert.deepEqual(parseOutput('pi', out), { a: 2 });
});

test('slack prompt is harness-neutral MCPLocker, read-only, with the open list', () => {
  const state = { ...emptyState(), lastAt: 1000, items: [{ permalink: 'p1', from: 'Ann', channel: 'DM', text: 'can you review?', ticked: false }] };
  const p = slackPrompt(state, 2000);
  assert.match(p, /mcplocker_search_tools/);
  assert.match(p, /slackv2\/messaging::slackv2_list_dms/);
  assert.match(p, /Never post, reply, react/);
  assert.match(p, /- p1 \| Ann in DM: can you review\?/);
  assert.doesNotMatch(p, /claude/i);
});

test('slack merge adds once, keeps ticks, resolves and forgets old ticks', () => {
  const now = 10_000_000;
  const state = emptyState();
  const fresh = merge(state, { items: [{ permalink: 'p1', kind: 'ask', from: 'Ann', channel: 'DM', text: 'x', urgent: true }], resolved: [] }, now);
  assert.equal(fresh.length, 1);
  assert.equal(state.items.length, 1);
  state.items[0].ticked = true; state.items[0].tickedAt = now; state.items[0].by = 'you';
  merge(state, { items: [{ permalink: 'p1', kind: 'ask', from: 'Ann', channel: 'DM', text: 'x changed', urgent: false }], resolved: [] }, now + 1);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].text, 'x changed');
  assert.equal(state.items[0].ticked, true);
  assert.equal(state.items.filter((i) => !i.ticked).length, 0);
  const old = now + 8 * 86_400_000;
  merge(state, { items: [], resolved: [] }, old);
  assert.equal(state.items.length, 0);
  assert.ok(state.dismissed.includes('p1'));
  // A later sweep cannot bring a dismissed permalink back.
  merge(state, { items: [{ permalink: 'p1', kind: 'ask', from: 'Ann', channel: 'DM', text: 'x', urgent: false }], resolved: [] }, old + 1);
  assert.equal(state.items.length, 0);
});

test('slack sweep resolution ticks open items and logs handled asks', () => {
  const now = 5000;
  const state = emptyState();
  merge(state, { items: [{ permalink: 'p1', kind: 'ask', from: 'Ann', channel: 'DM', text: 'x' }, { permalink: 'p2', kind: 'fyi', from: 'Bo', channel: '#t', text: 'y' }], resolved: [] }, now);
  merge(state, { items: [], resolved: ['p1', 'p2'] }, now + 10);
  assert.deepEqual(state.items.map((i) => [i.permalink, i.ticked, i.by]), [['p1', true, 'sweep'], ['p2', true, 'sweep']]);
  assert.deepEqual(state.handled.map((h) => h.permalink), ['p1']);
});

test('slack Inbox actions: tick, skip, untick, clear', () => {
  const now = 9000;
  const state = emptyState();
  merge(state, { items: [{ permalink: 'p1', kind: 'ask', from: 'Ann', channel: 'DM', text: 'x' }, { permalink: 'p2', kind: 'ask', from: 'Bo', channel: 'DM', text: 'y' }], resolved: [] }, now);
  apply(state, { op: 'tick', ids: ['p1'] }, now + 1);
  apply(state, { op: 'skip', ids: ['p2'] }, now + 2);
  assert.deepEqual(state.handled.map((h) => h.permalink), ['p1']);
  assert.equal(state.items.find((i) => i.permalink === 'p2').by, 'skipped');
  apply(state, { op: 'untick', ids: ['p1'] }, now + 3);
  assert.equal(state.items.find((i) => i.permalink === 'p1').ticked, false);
  assert.deepEqual(state.handled, []);
  apply(state, { op: 'tick', ids: ['p1', 'p2'] }, now + 4);
  apply(state, { op: 'clear', ids: [] }, now + 5);
  assert.equal(state.items.length, 0);
  assert.deepEqual(state.dismissed.sort(), ['p1', 'p2']);
});

test('publish shows open items and today\'s ticked ones, with sweep status', () => {
  const state = emptyState();
  const now = Date.now();
  state.items = [
    { permalink: 'open', ticked: false },
    { permalink: 'today', ticked: true, tickedAt: now },
    { permalink: 'old', ticked: true, tickedAt: now - 3 * 86_400_000 },
  ];
  state.lastAt = now;
  const p = publish(state, { running: false, error: null });
  assert.deepEqual(p.items.map((i) => i.permalink), ['open', 'today']);
  assert.equal(p.lastAt, now);
  assert.equal(p.running, false);
});

test('settings defaults, one-level patch and hour ranges', () => {
  const d = withDefaults({});
  assert.equal(d.llm.harness, 'yukon');
  assert.equal(d.slack.enabled, false);
  assert.equal(d.github.everyMin, 3);
  const merged = withDefaults({ slack: { enabled: true, everyMin: 15 } });
  assert.deepEqual(merged.slack, { enabled: true, everyMin: 15, hours: [9, 19] });
  assert.deepEqual(patch({ slack: { enabled: false, everyMin: 60 } }, { slack: { enabled: true } }).slack, { enabled: true, everyMin: 60 });
  assert.equal(inHours(12, [9, 19]), true);
  assert.equal(inHours(20, [9, 19]), false);
  assert.equal(inHours(23, [22, 6]), true);
  assert.equal(inHours(12, [22, 6]), false);
});

test('ciState: failing, pending and passing rollups', () => {
  assert.deepEqual(ciState([]), { ci: 'none', failed: [] });
  assert.deepEqual(ciState([{ __typename: 'CheckRun', name: 'test', conclusion: 'FAILURE', detailsUrl: 'u' }]), { ci: 'fail', failed: [{ name: 'test', url: 'u' }] });
  assert.equal(ciState([{ __typename: 'CheckRun', status: 'IN_PROGRESS' }]).ci, 'pending');
  assert.equal(ciState([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }]).ci, 'pass');
});

test('snippet: starts at the last question, or keeps the last four lines', () => {
  const q = 'line one\nDo you want to continue?\n1. yes\n2. no\n';
  assert.equal(snippet(q), 'Do you want to continue? · 1. yes · 2. no');
  assert.equal(snippet('a\nb\nc\nd\ne\n'), 'b · c · d · e');
});

test('agent items: blocked first, finished dismissible until next finish', () => {
  const agents = [
    { address: 'a1', status: 'blocked', space_name: 'S', tab_name: 'T', seq: 1 },
    { address: 'a2', status: 'done', space_name: 'S', tab_name: 'U', seq: 2, title: 'Agent' },
    { address: 'a3', status: 'done', space_name: 'S', tab_name: 'V', seq: 3 },
    { address: 'a4', status: 'working', space_name: 'S', tab_name: 'W', seq: 4 },
  ];
  const items = agentItems(agents, { snippets: { a1: 'Need approval?' }, dismissed: { a2: 2 }, timeOf: () => 100 });
  assert.deepEqual(items.map((i) => [i.kind, i.section, i.title, i.dismissible ?? false]), [
    ['AGENT', 0, 'S · T', false],
    ['DONE', 1, 'S · V finished', true],
  ]);
  assert.equal(items[0].body, 'Need approval?');
  assert.equal(finish(agents[1]), 2);
  assert.equal(isDismissed({ a2: 2 }, agents[1]), true);
  assert.equal(isDismissed({ a2: 1 }, agents[1]), false);
});

test('github items: failed CI and review requests only', () => {
  const items = githubItems({
    prs: [
      { number: 5, url: 'u5', title: 'T', spaceName: 'S', ci: 'fail', failed: [{ name: 'lint', url: 'l' }, { name: 'test', url: 't' }, { name: 'x' }] },
      { number: 6, url: 'u6', title: 'ok', spaceName: 'S', ci: 'pass', failed: [] },
    ],
    reviews: [{ number: 7, url: 'u7', title: 'R', repo: 'o/r', author: 'ann' }],
  });
  assert.deepEqual(items.map((i) => [i.kind, i.title, i.url]), [
    ['CI', '#5 failed: lint, test', 'u5'],
    ['PR', 'Review requested: #7', 'u7'],
  ]);
});

test('inboxItems includes open Slack asks only, and counts by group', () => {
  const slack = { items: [
    { permalink: 'p1', kind: 'ask', from: 'Ann', channel: 'DM', text: 'x', urgent: false, ticked: false, at: 1 },
    { permalink: 'p2', kind: 'ask', from: 'Bo', channel: 'DM', text: 'y', ticked: true, at: 1 },
    { permalink: 'p3', kind: 'fyi', from: 'Cy', channel: '#t', text: 'z', ticked: false, at: 1 },
  ] };
  const items = inboxItems({ agents: [], github: {}, slack, slackEnabled: true });
  assert.deepEqual(items.map((i) => i.permalink), ['p1']);
  assert.equal(items[0].section, 2);
  const urgent = slackItems({ items: [{ permalink: 'p4', kind: 'ask', from: 'D', channel: 'DM', text: 'u', due: 'today', ticked: false, at: 1 }] });
  assert.equal(urgent[0].section, 0);
  const all = inboxItems({ agents: [{ address: 'a', status: 'blocked', space_name: 'S', tab_name: 'T' }], github: {}, slack, slackEnabled: false });
  assert.deepEqual(all.map((i) => i.kind), ['AGENT']);
  assert.deepEqual(counts(items), { all: 1, agents: 0, slack: 1, github: 0 });
});

test('snooze hides an item until its time, or wakes early when the item changes', () => {
  const now = 1_000_000;
  const ci = githubItems({ prs: [{ number: 9, url: 'u9', title: 'T', spaceName: 'S', ci: 'fail', failed: [{ name: 'approval' }] }] })[0];
  const snoozed = { [ci.key]: { until: now + 60_000, sig: signature(ci) } };
  assert.equal(isSnoozed(ci, snoozed, now), true);
  assert.equal(isSnoozed(ci, snoozed, now + 60_000), false);
  assert.deepEqual(visibleItems([ci], snoozed, now), []);
  const changed = githubItems({ prs: [{ number: 9, url: 'u9', title: 'T', spaceName: 'S', ci: 'fail', failed: [{ name: 'tests' }] }] })[0];
  assert.equal(isSnoozed(changed, snoozed, now), false);
  assert.equal(isSnoozed(ci, {}, now), false);
});
