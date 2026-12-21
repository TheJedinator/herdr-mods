import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

let serve;
let failWith = null; // the answer GitHub sends beside, or instead of, data when it refuses part of a query
// gh api --hostname <host> -f query=… -f name=value … graphql
globalThis.reviewMineExec = async (_bin, args) => {
  if (args[0] === '--version') return { code: 0, stdout: 'gh version', stderr: '' };
  const vars = {};
  for (let i = 0; i < args.length; i++) if (args[i] === '-f' || args[i] === '-F') {
    const arg = args[++i], eq = arg.indexOf('=');
    vars[arg.slice(0, eq)] = arg.slice(eq + 1);
  }
  const { query, ...values } = vars;
  const response = serve(query, values);
  if (failWith) { const extra = failWith; failWith = null; return { code: 1, stdout: JSON.stringify({ ...response, ...extra }), stderr: '' }; }
  return { code: 0, stdout: JSON.stringify(response), stderr: '' };
};
const hooks = registerHooks({ resolve(name, ctx, next) {
  return name === 'herdr' ? { url: 'data:text/javascript,export const exec = globalThis.reviewMineExec', shortCircuit: true } : next(name, ctx);
} });
const { loadPRs, mergePR, prState, setAutoMerge } = await import('../mods/review/mine.js');
hooks.deregister();
delete globalThis.reviewMineExec;

const page = (nodes = [], endCursor = null) => ({ nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } });
const head = 'a'.repeat(40);
const ci = state => ({ commits: { nodes: [{ commit: { oid: head, statusCheckRollup: state && { state } } }] } });
const today = new Date().toISOString(), old = '2000-01-01T00:00:00Z';
function raw(number = 1, fields = {}) {
  return { id: `PR${number}`, url: `https://github.com/upstream/repo/pull/${number}`, viewerDidAuthor: true, number, title: `PR ${number}`,
    state: 'OPEN', headRefOid: head, headRefName: 'topic', baseRefName: 'main', updatedAt: today, headRepository: { nameWithOwner: 'fork/repo' },
    repository: { nameWithOwner: 'upstream/repo', viewerDefaultMergeMethod: 'MERGE', mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false },
    isDraft: false, isInMergeQueue: false, isMergeQueueEnabled: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null,
    reviewRequests: { totalCount: 0 }, ...ci('SUCCESS'), comments: page(), reviews: page(), reviewThreads: page(), ...fields };
}
const selected = { repo: 'upstream/repo', number: 1, url: raw().url, head, target: 'main' };
const authored = (open, merged = []) => () => ({ data: { viewer: { pullRequests: page(open) }, merged: { nodes: merged } } });
const found = p => ({ data: { repository: { pullRequest: p } } });

test('state labels separate blocked approvals, pending CI, unknown and ready; preserve both red actions', async () => {
  const cases = [
    [{ ...ci('FAILURE'), reviewDecision: 'CHANGES_REQUESTED' }, /Failing CI.*Changes requested/i, 'red', false],
    [{ ...ci('ERROR') }, /Failing CI/i, 'red', false],
    [{ reviewDecision: 'CHANGES_REQUESTED' }, /Changes requested/i, 'red', false],
    [{ reviewDecision: 'APPROVED', mergeStateStatus: 'BLOCKED' }, /Approved.*blocked/i, 'green', false],
    [{ reviewDecision: 'REVIEW_REQUIRED' }, /Waiting for review/i, 'blue', false],
    [{ ...ci('PENDING'), mergeStateStatus: 'UNSTABLE' }, /Checks pending/i, 'blue', false],
    [{ isDraft: true }, /Draft/i, 'muted', false],
    [{ mergeable: 'UNKNOWN' }, /unknown/i, 'muted', false],
    [{ commits: { nodes: [] } }, /unknown/i, 'muted', false],
    [{ ...ci(null) }, /Ready to merge/i, 'green', true],
    [{ isMergeQueueEnabled: true }, /Ready for merge queue/i, 'green', true],
    [{ isInMergeQueue: true }, /In merge queue/i, 'green', false],
  ];
  serve = authored(cases.map(([fields], i) => raw(i + 1, fields)));
  const rows = await loadPRs(null);
  for (const [i, [, label, tone, ready]] of cases.entries()) {
    assert.match(rows[i].status, label);
    assert.deepEqual([rows[i].tone, rows[i].ready, rows[i].compass], [tone, ready, null]);
  }
  assert.ok(rows[0].failed && rows[0].changesRequested);
});

test('drafts, failed CI, requested changes, conflicts and outdated branches need the author; waiting on checks or review does not', async () => {
  serve = authored([ { isDraft: true }, ci('FAILURE'), { reviewDecision: 'CHANGES_REQUESTED' },
    { reviewDecision: 'REVIEW_REQUIRED', mergeable: 'CONFLICTING' }, { mergeStateStatus: 'BEHIND' },
    ci('PENDING'), { reviewDecision: 'REVIEW_REQUIRED' }, {} ].map((fields, i) => raw(i + 1, fields)));
  assert.deepEqual((await loadPRs(null)).map(p => p.needsAuthor), [true, true, true, true, true, false, false, false]);
});

test('all open PRs across pages, plus merged PRs from a search dated seven days back', async () => {
  const week = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  serve = (query, { after, merged }) => {
    if (after) return { data: { viewer: { pullRequests: page([raw(2, { updatedAt: old })]) } } };
    assert.equal(merged, `is:pr author:@me is:merged merged:>=${week} sort:updated-desc`);
    // The search can return a PR that is open again or listed twice: only merged ones count.
    return { data: { viewer: { pullRequests: page([raw(1)], 'open2') }, merged: { nodes: [raw(4, { state: 'MERGED' }), raw(5), raw(1, { state: 'MERGED' })] } } };
  };
  const rows = await loadPRs(null);
  assert.deepEqual(rows.map(p => [p.number, p.merged]), [[1, false], [2, false], [4, true]]);
  assert.deepEqual([rows[2].tone, rows[2].ready], ['purple', false]);
  assert.equal(rows[0].headRepo, 'fork/repo');
});

const review = (login, oid, state = 'COMMENTED') => ({ author: { login }, commit: { oid }, state, submittedAt: old, viewerDidAuthor: false });
test('Compass is a submitted review by the exact login on this SHA, not a stale review, bot mention or pending draft', async () => {
  const nearMisses = [review('compass-bot', head), review('compass', 'previous'), review('compass', head, 'PENDING')];
  serve = authored([raw(1, { reviews: page(nearMisses), comments: page([{ author: { login: 'compass' }, createdAt: old }]) })]);
  assert.equal((await loadPRs('compass'))[0].compass, false);
  const thread = { id: 'T1', isResolved: false, comments: page([{ createdAt: today, viewerDidAuthor: true, state: 'SUBMITTED' }], 'replies2') };
  const p = raw(1, { reviews: page(nearMisses, 'reviews2'), reviewThreads: page([], 'threads2') });
  const replyAt = '2025-01-01T00:00:00Z';
  serve = (query, vars) => {
    if (!vars.id) return authored([p])(query, vars);
    const [field, nodes] = {
      reviews2: ['reviews', [review('Compass', head)]], threads2: ['reviewThreads', [thread]],
      replies2: ['comments', [{ createdAt: replyAt, state: 'SUBMITTED', viewerDidAuthor: false }]],
    }[vars.after];
    if (vars.after === 'replies2') assert.equal(vars.id, thread.id);
    return { data: { node: { [field]: page(nodes) } } };
  };
  const [row] = await loadPRs('compass');
  assert.deepEqual([row.compass, row.activity, row.unresolved, row.unanswered], [true, replyAt, 1, 0], 'my reply today is the last word on the thread');
});

test('an unresolved thread I replied to last is not one I owe an answer', async () => {
  const thread = (id, ...authors) => ({ id, isResolved: false,
    comments: page(authors.map((mine, i) => ({ createdAt: `2026-01-0${i + 1}T00:00:00Z`, state: 'SUBMITTED', viewerDidAuthor: mine }))) });
  serve = authored([raw(1, { reviewThreads: page([thread('A', false, true), thread('B', true, false), thread('C', false)]) })]);
  const [row] = await loadPRs(null);
  assert.deepEqual([row.unresolved, row.unanswered], [3, 2]);
});

test('stale head, retarget, lost ownership or blocked preflight never reach a mutation', async () => {
  for (const [fields, message] of [[{ headRefOid: 'new' }, /changed/i], [{ baseRefName: 'release' }, /changed/i],
    [{ viewerDidAuthor: false }, /account/i], [{ ...ci('FAILURE') }, /Failing CI/i], [{ state: 'MERGED' }, /Cannot merge/i]]) {
    serve = query => { assert.match(query, /^query /); return found(raw(1, fields)); };
    await assert.rejects(mergePR(selected), message);
  }
});

test('queue and direct merges use the confirmed SHA without bypass or enabling auto-merge', async () => {
  for (const queue of [true, false]) {
    serve = (query, vars) => {
      if (query.startsWith('query')) return found(raw(1, { isMergeQueueEnabled: queue }));
      assert.match(query, /expectedHeadOid: \$head/);
      assert.equal(vars.head, selected.head);
      assert.equal(vars.id, 'PR1');
      if (queue) {
        assert.match(query, /enqueuePullRequest\(/);
        return { data: { enqueuePullRequest: { mergeQueueEntry: { id: 'entry' } } } };
      }
      assert.match(query, /mergePullRequest\(/);
      assert.equal(vars.method, 'SQUASH'); // viewer's preferred merge commit is disabled
      return { data: { mergePullRequest: { pullRequest: { merged: true } } } };
    };
    assert.match(await mergePR(selected), queue ? /Queued/ : /Merged/);
  }
});

test('GitHub rejection after preflight is surfaced without trying another method', async () => {
  let writes = 0;
  serve = query => {
    if (query.startsWith('query')) return found(raw());
    writes++;
    return { errors: [{ message: 'Head branch was modified' }] };
  };
  await assert.rejects(mergePR(selected), /Head branch was modified/);
  assert.equal(writes, 1);
});

test('a lost reply after submitting a queue entry never replays the mutation', async () => {
  let writes = 0;
  serve = query => {
    if (query.startsWith('query')) return found(raw(1, { isMergeQueueEnabled: true }));
    writes++;
    throw new Error('Connection lost');
  };
  await assert.rejects(mergePR(selected), /Connection lost/);
  assert.equal(writes, 1);
});

test('PR state maps checks and reviewers, and offers the branch only while it still points at the head', async () => {
  const run = (name, status, conclusion) => ({ __typename: 'CheckRun', name, status, conclusion, detailsUrl: `https://ci/${name}`, checkSuite: { workflowRun: { databaseId: 9 } } });
  const contexts = [run('build', 'COMPLETED', 'FAILURE'), run('lint', 'IN_PROGRESS', null), run('docs', 'QUEUED', null),
    run('skip', 'COMPLETED', 'SKIPPED'), { __typename: 'StatusContext', context: 'legacy', state: 'SUCCESS', targetUrl: null }];
  const p = raw(1, { isCrossRepository: false, headRef: { id: 'REF', target: { oid: head } },
    requested: { nodes: [{ requestedReviewer: { login: 'amy' } }, { requestedReviewer: { slug: 'team', organization: { login: 'org' } } }] },
    latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'bob' } }, { state: 'COMMENTED', author: { login: 'amy' } }, { state: 'PENDING', author: { login: 'me' } }] },
    checks: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] } });
  serve = () => ({ data: { repository: { pullRequest: p } } });
  const repo = { host: 'github.com', repo: 'upstream/repo', on: null };
  const s = await prState(repo, 1);
  assert.deepEqual(s.checks.map(c => [c.name, c.state, c.run]),
    [['build', 'failed', 9], ['lint', 'running', 9], ['docs', 'pending', 9], ['skip', 'skipped', 9], ['legacy', 'success', null]]);
  // A pending request wins over an earlier comment; my own draft review is not a reviewer.
  assert.deepEqual(s.reviewers, [{ login: 'bob', state: 'APPROVED' }, { login: 'amy', state: 'REQUESTED' }, { login: 'org/team', state: 'REQUESTED' }]);
  assert.equal(s.branchRef, 'REF');
  p.headRef = { id: 'REF', target: { oid: 'b'.repeat(40) } };
  assert.equal((await prState(repo, 1)).branchRef, null);
  p.headRef = null;
  assert.equal((await prState(repo, 1)).branchRef, null);
});

// gh exits 1 when GitHub refuses any part of a query: a repository behind an IP allow list,
// for one. The refused row arrives as null; the rest of the answer is still the list.
test('a refused pull request is left out of the list and reported, never raised as raw JSON', async () => {
  serve = authored([null, raw(1)], []);
  failWith = { errors: [{ type: 'FORBIDDEN', message: 'acme has an IP allow list enabled' }] };
  const hidden = [];
  const rows = await loadPRs(null, hidden);
  assert.deepEqual(rows.map(p => p.number), [1]);
  assert.deepEqual(hidden, ['acme has an IP allow list enabled']);
});

test('a query with no data fails with GitHub’s message, not the response body', async () => {
  serve = () => ({});
  failWith = { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] };
  await assert.rejects(loadPRs(null), (err) => err.message === 'Resource not accessible');
});

test('the row keeps the names of failing checks, not passing or pending ones', async () => {
  const contexts = [{ __typename: 'CheckRun', name: 'rspec', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'lint', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'build', conclusion: null }, { __typename: 'StatusContext', context: 'ci/legacy', state: 'ERROR' }];
  serve = authored([raw(1, { ...ci('FAILURE'), checkRuns: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] } })]);
  assert.deepEqual((await loadPRs(null))[0].failing, ['rspec', 'ci/legacy']);
});

test('auto-merge turns on only at the confirmed head, with an allowed method, and turns off', async () => {
  const repoFields = { viewerDefaultMergeMethod: 'MERGE', mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false, autoMergeAllowed: true };
  const writes = [];
  const serveWith = (fields) => (query, vars) => {
    if (query.startsWith('query')) return found(raw(1, { repository: { nameWithOwner: 'upstream/repo', ...repoFields }, ...fields }));
    writes.push([query.match(/(enable|disable)PullRequestAutoMerge/)[0], vars]);
    return { data: {} };
  };
  serve = serveWith({ headRefOid: 'new' });
  await assert.rejects(setAutoMerge(selected, true), /changed/i);
  serve = serveWith({});
  assert.match(await setAutoMerge(selected, true), /squash/);
  assert.deepEqual(writes.pop(), ['enablePullRequestAutoMerge', { id: 'PR1', head, method: 'SQUASH' }]);
  serve = serveWith({ autoMergeRequest: { enabledAt: today } });
  await setAutoMerge(selected, false);
  assert.deepEqual(writes.pop(), ['disablePullRequestAutoMerge', { id: 'PR1' }]);
  serve = serveWith({ repository: { nameWithOwner: 'upstream/repo', ...repoFields, autoMergeAllowed: false } });
  await assert.rejects(setAutoMerge(selected, true), /does not allow/);
  assert.equal(writes.length, 0);
});
