import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pullBadge } from '../mods/my-side/pulls.js';

const branch = 'feature/some-work';
const nameWithOwner = 'me/project';
const open = {
  number: 42, state: 'OPEN', createdAt: '2026-01-01', headRefName: branch,
  url: 'https://github.com/me/project/pull/42',
  headRefOid: 'a'.repeat(40), headRepository: { nameWithOwner },
  isDraft: false, reviewDecision: 'APPROVED', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
};

function lookup({ prs = [], parent = null, published = true, origin = 'https://github.com/me/project.git', ancestor = true, offline = false } = {}) {
  const exec = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') return origin ? { code: 0, stdout: origin } : { code: 2 };
    if (command === 'ssh') return { code: 0, stdout: 'hostname github.com\n' };
    if (command === 'git' && args[0] === 'merge-base') return { code: ancestor ? 0 : 1 };
    if (command === 'gh') return offline ? { code: 1 } : { code: 0, stdout: JSON.stringify({ data: { repository: {
      nameWithOwner, ref: published ? { name: branch } : null, pullRequests: { nodes: prs },
      parent: parent && { pullRequests: { nodes: parent } },
    } } }) };
    throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
  };
  return pullBadge(exec, { cwd: '/worktree', on: 'dev', branch });
}

for (const [label, fields, kind] of [
  ['mergeable with passing checks', {}, 'ready'],
  ['mergeable but waiting on review', { reviewDecision: 'REVIEW_REQUIRED' }, 'waiting'],
  ['mergeable but checks are not passing', { mergeStateStatus: 'UNSTABLE' }, 'waiting'],
  ['draft', { isDraft: true }, 'waiting'],
  ['unknown mergeability', { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }, 'waiting'],
  ['merge conflict', { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, 'waiting'],
  ['changes requested even on a draft', { isDraft: true, reviewDecision: 'CHANGES_REQUESTED' }, 'changes'],
]) {
  test(label, async () => {
    const badge = await lookup({ prs: [{ ...open, ...fields }] });
    assert.equal(badge.kind, kind);
    assert.equal(badge.url, open.url);
  });
}

test('a merged PR survives deletion of the remote branch', async () => {
  assert.deepEqual(await lookup({ prs: [{ ...open, state: 'MERGED' }], published: false }), { number: 42, kind: 'merged', label: 'Merged' });
});

test('a repurposed local branch does not inherit the previous PR', async () => {
  const prs = [{ ...open, state: 'MERGED' }];
  assert.equal(await lookup({ prs, ancestor: false }), null);
  assert.equal((await lookup({ prs, ancestor: false, published: false })).kind, 'unpublished');
});

test('a closed but unmerged PR is not marked as merged', async () => {
  assert.deepEqual(await lookup({ prs: [{ ...open, state: 'CLOSED' }] }), { number: 42, kind: 'closed', label: 'Closed without merging' });
});

test('an open PR from our fork wins over old history and same-named branches', async () => {
  const prs = [{ ...open, state: 'MERGED', createdAt: '2026-02-01' }];
  const parent = [
    { ...open, number: 88, headRepository: { nameWithOwner: 'elsewhere/project' }, createdAt: '2026-03-01' },
    { ...open, number: 99, headRefName: 'other-branch', createdAt: '2026-03-01' },
    { ...open, number: 11, url: 'https://github.com/upstream/project/pull/11' },
  ];
  const badge = await lookup({ prs, parent, origin: 'git@gh-work:me/project.git' });
  assert.equal(badge.number, 11);
  assert.equal(badge.url, 'https://github.com/upstream/project/pull/11');
});

test('published, unpublished, no origin, and non-GitHub origins are distinct', async () => {
  assert.equal(await lookup(), null);
  assert.equal((await lookup({ published: false })).label, 'Branch not on origin');
  assert.equal((await lookup({ origin: null })).label, 'No Git remote named origin');
  assert.equal(await lookup({ origin: 'https://gitlab.com/me/project.git', published: false }), null);
});

test('a failed API request is not classified as an unpublished branch', async () => {
  await assert.rejects(lookup({ offline: true, published: false }), /GitHub status unavailable/);
});
