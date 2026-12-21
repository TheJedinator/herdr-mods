import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

let serve;
globalThis.reviewQueueExec = async (_bin, args) => {
  if (args.includes('user')) return { code: 0, stdout: 'Me\n', stderr: '' };
  const query = args[args.indexOf('-f') + 1].slice('query='.length);
  return { code: 0, stdout: JSON.stringify(serve(query)), stderr: '' };
};
const hooks = registerHooks({ resolve(name, ctx, next) {
  return name === 'herdr' ? { url: 'data:text/javascript,export const exec = globalThis.reviewQueueExec', shortCircuit: true } : next(name, ctx);
} });
const { queue } = await import('../mods/review/hosting.js');
hooks.deregister();

const node = (number, login, extra = {}) => ({ number, title: `PR ${number}`, isDraft: false, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
  url: `https://github.com/o/r/pull/${number}`, headRefName: 'b', baseRefName: 'main', headRefOid: 'h', baseRefOid: 'g', isCrossRepository: false,
  additions: 1, deletions: 0, changedFiles: 1, reviewDecision: null, author: { login, __typename: 'User' }, repository: { nameWithOwner: 'o/r' },
  mine: { nodes: [] }, commits: { nodes: [{ commit: { committedDate: '2026-01-02T00:00:00Z', statusCheckRollup: { state: 'SUCCESS' } } }] },
  reviewThreads: { nodes: [] }, ...extra });

test('the queue leaves out my own PRs and marks bots and my last review', async () => {
  serve = (query) => {
    assert.match(query, /reviews\(author: \$me, last: 1\)/);
    return { data: { s0: { nodes: [] }, s1: { nodes: [
      node(1, 'me'), node(2, 'alice', { mine: { nodes: [{ submittedAt: '2026-01-01T12:00:00Z' }] } }),
      node(3, 'dependabot', { author: { login: 'dependabot', __typename: 'Bot' } }),
    ] } } };
  };
  const rows = await queue({ host: 'github.com', repo: 'o/r', on: null }, { org: 'o', teams: ['o/cards'] });
  assert.deepEqual(rows.map(r => [r.number, r.bot, Boolean(r.reviewedAt) && r.reviewedAt < r.pushedAt]), [[2, false, true], [3, true, false]]);
});
