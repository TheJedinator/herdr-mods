import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Only the native bridge is replaced; the matcher is pure.
const hooks = registerHooks({ resolve(name, ctx, next) {
  return name === 'herdr' ? { shortCircuit: true, url: 'data:text/javascript,export const {exec} = globalThis.herdr' } : next(name, ctx);
} });
globalThis.herdr = { exec: async () => ({ code: 1, stdout: '', stderr: '' }) };
const { matcher, prFields } = await import('../mods/review/lib.js');
hooks.deregister();
delete globalThis.herdr;

const pr = { number: 37247, title: 'Index Kyriba confirmation files', author: 'ducngn', repo: 'wealthsimple/fort-knox', branch: 'ducngn/kyriba-delivery' };
const hit = (query, row = pr) => matcher(query, prFields)(row);

test('every word must appear, in any order and any case', () => {
  assert.equal(hit('kyriba'), true);
  assert.equal(hit('KYRIBA'), true);
  assert.equal(hit('files kyriba'), true);
  assert.equal(hit('kyriba missing'), false);
});

test('a PR is found by number, with or without #, and by author, repo and branch', () => {
  assert.equal(hit('37247'), true);
  assert.equal(hit('#37247'), true);
  assert.equal(hit('3'), true);
  assert.equal(hit('ducngn'), true);
  assert.equal(hit('fort-knox'), true);
  assert.equal(hit('kyriba-delivery'), true);
});

test('"/" and "-" are interchangeable, so a path-like query finds a slug branch', () => {
  assert.equal(hit('ducngn/kyriba'), true);
  assert.equal(hit('kyriba delivery'), true);
  assert.equal(hit('fort/knox'), true);
});

test('a quoted phrase matches as one, and an empty query keeps everything', () => {
  assert.equal(hit('"Index Kyriba"'), true);
  assert.equal(hit('"Kyriba Index"'), false);
  assert.equal(hit(''), true);
  assert.equal(hit('   '), true);
});

test('a number in a title is found separately from the PR number', () => {
  const row = { number: 9, title: 'FCM-2222: publish prepaid ATM', author: 'x', repo: 'o/r', branch: 'b' };
  assert.equal(hit('fcm-2222', row), true);
  assert.equal(hit('fcm 2222', row), true);
  assert.equal(hit('2222', row), true);
  assert.equal(hit('#9', row), true);
  assert.equal(hit('deposit', row), false);
});
