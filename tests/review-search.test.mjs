import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Only the native bridge is replaced; the matcher is pure.
const hooks = registerHooks({ resolve(name, ctx, next) {
  return name === 'herdr' ? { shortCircuit: true, url: 'data:text/javascript,export const {exec} = globalThis.herdr' } : next(name, ctx);
} });
globalThis.herdr = { exec: async () => ({ code: 1, stdout: '', stderr: '' }) };
const { matcher, prFields, prRef } = await import('../mods/review/lib.js');
hooks.deregister();
delete globalThis.herdr;

const pr = { number: 37247, title: 'Index Kyriba confirmation files', author: 'ducngn', repo: 'acme/some-repo', branch: 'ducngn/kyriba-delivery' };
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
  assert.equal(hit('some-repo'), true);
  assert.equal(hit('kyriba-delivery'), true);
});

test('"/" and "-" are interchangeable, so a path-like query finds a slug branch', () => {
  assert.equal(hit('ducngn/kyriba'), true);
  assert.equal(hit('kyriba delivery'), true);
  assert.equal(hit('some/repo'), true);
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

test('a typed PR reference becomes a pull link; plain words and bare names do not', () => {
  const here = { repo: { host: 'github.com', repo: 'acme/web' }, org: 'acme' };
  assert.equal(prRef('#12', here), 'https://github.com/acme/web/pull/12');
  assert.equal(prRef('12', here), 'https://github.com/acme/web/pull/12');
  assert.equal(prRef('api#7', here), 'https://github.com/acme/api/pull/7');
  assert.equal(prRef('other/api#7', here), 'https://github.com/other/api/pull/7');
  assert.equal(prRef('https://github.com/a/b/pull/3/files', here), 'https://github.com/a/b/pull/3');
  assert.equal(prRef('api#7', { org: 'acme' }), 'https://github.com/acme/api/pull/7');
  assert.equal(prRef('#12', { org: 'acme' }), null, 'a bare number needs a repo');
  for (const text of ['fix login', 'api7', 'api', '#0']) assert.equal(prRef(text, here), null, text);
});
