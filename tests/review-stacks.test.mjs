import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stackOrder, stackInfo } from '../mods/review/stacks.js';

const pr = (number, branch, target, repo = 'o/r') => ({ number, branch, target, repo, url: `u${number}` });

test('a PR follows the PR it sits on, one level deeper, whatever order the list had', () => {
  const rows = [pr(3, 'c', 'b'), pr(9, 'x', 'main'), pr(1, 'a', 'main'), pr(2, 'b', 'a')];
  assert.deepEqual(stackOrder(rows).map(({ pr, depth }) => [pr.number, depth]), [[9, 0], [1, 0], [2, 1], [3, 2]]);
});

test('a branch of the same name in another repo is not a base, and a cycle stays flat', () => {
  assert.deepEqual(stackOrder([pr(1, 'a', 'main'), pr(2, 'b', 'a', 'o/other')]).map(({ depth }) => depth), [0, 0]);
  assert.deepEqual(stackOrder([pr(1, 'a', 'b'), pr(2, 'b', 'a')]).map(({ depth }) => depth), [0, 0]);
});

test('every PR in a stack of two or more knows its place and what it sits on', () => {
  const rows = [pr(1, 'a', 'main'), pr(2, 'b', 'a'), pr(3, 'c', 'b'), pr(4, 'd', 'main')];
  const info = stackInfo(rows);
  assert.deepEqual([...info].map(([url, i]) => [url, i.pos, i.size, i.below?.number ?? null]),
    [['u1', 1, 3, null], ['u2', 2, 3, 1], ['u3', 3, 3, 2]]);
  assert.ok(!info.has('u4'), 'a lone PR is no stack');
});
