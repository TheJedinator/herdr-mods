import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiIds, rawIds, nextUnreviewed } from '../mods/review/progress.js';
import { cantFinish } from '../mods/review/drafts.js';

test('a new push retains unchanged marks and advances to the first changed file', () => {
  const files = [{path:'a'}, {path:'b'}];
  const before = rawIds(':100644 100644 aa bb M\0a\0:100644 100644 cc dd M\0b\0');
  const marks = Object.fromEntries(before);
  assert.equal(nextUnreviewed(files, marks, before, 'b'), null);
  const after = rawIds(':100644 100644 aa ee M\0a\0:100644 100644 cc dd M\0b\0');
  assert.equal(nextUnreviewed(files, marks, after, 'b'), 'a');
  for (const [before, after] of [
    [':100644 000000 aa 00 D\0a\0', ':100644 000000 bb 00 D\0a\0'],
    [':100644 100755 aa aa M\0a\0', ':100755 100644 aa aa M\0a\0'],
    [':100644 100644 aa bb R090\0old\0a\0', ':100644 100644 aa bb R090\0other\0a\0'],
  ]) assert.notEqual(rawIds(before).get('a'), rawIds(after).get('a'));
});

test('API text and binary changes invalidate marks without invalidating unrelated text patches', () => {
  const ids = (patch, sha, base) => apiIds([{path:'a',patch,sha}], base).get('a');
  assert.equal(ids('+old','a','base1'), ids('+old','a','base2'));
  assert.notEqual(ids('+old','a','base1'), ids('+new','b','base1'));
  assert.notEqual(ids(null,'a','base1'), ids(null,'b','base1'));
  assert.notEqual(ids(null,'a','base1'), ids(null,'a','base2'));
  assert.equal(ids(null,null,'base1'), undefined);
});

test('preflight never publishes stale lines, empty feedback or an ineligible decision', () => {
  const detail = {state:'open',canApprove:true};
  const send = (event, extra) => cantFinish({detail,event,refsHead:'new',...extra});
  assert.equal(send('APPROVE'), null);
  assert.match(send('COMMENT'), /Nothing/);
  assert.match(send('REQUEST_CHANGES'), /summary/);
  assert.equal(send('COMMENT',{drafts:[{head:'new'}]}), null);
  assert.match(send('APPROVE',{drafts:[{head:'old'}]}), /older/);
  assert.match(send('APPROVE',{detail:{...detail, approvedByMe:true}}), /already approved/);
  assert.match(send('REQUEST_CHANGES',{detail:{...detail,canApprove:false}}), /can't approve/);
  for (const state of ['closed','merged']) assert.match(send('APPROVE',{detail:{...detail,state}}), new RegExp(state));
});
