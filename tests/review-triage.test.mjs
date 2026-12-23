import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bucket, triage, waitingOnMe } from '../mods/review/triage.js';

const team = new Set(['alice']);
const pr = (extra = {}) => ({ author: 'alice', why: 'cards', ci: 'success', draft: false, bot: false, approved: false, reviewedAt: null, pushedAt: 10, ...extra });

test('each request lands in the one group that says what it asks of me', () => {
  const cases = [
    [{}, 'team'],
    [{ author: 'Stranger' }, 'owners'],
    [{ why: 'you', author: 'stranger' }, 'you'],
    [{ reviewedAt: 5 }, 'again'],
    [{ reviewedAt: 20 }, 'waiting'],
    [{ ci: 'failed' }, 'failing'],
    [{ ci: 'failed', why: 'you' }, 'you'],
    [{ approved: true }, 'approved'],
    [{ draft: true, why: 'you' }, 'drafts'],
    [{ bot: true, why: 'you' }, 'bots'],
    [{ add: 1000, del: 0, why: 'you' }, 'you'],
    [{ add: 900, del: 101, why: 'you' }, 'big'],
    [{ add: 1500, del: 600 }, 'big'],
  ];
  for (const [extra, want] of cases) assert.equal(bucket(pr(extra), team), want, JSON.stringify(extra));
});

test('without team members every team request counts as a teammate, so nothing hides by mistake', () => {
  assert.equal(bucket(pr({ author: 'stranger' }), null), 'team');
});

test('groups come in priority order, empty ones dropped, and only the open ones count as waiting', () => {
  const rows = [pr({ author: 'x' }), pr({ bot: true }), pr(), pr({ reviewedAt: 5 })];
  assert.deepEqual(triage(rows, team).map(g => [g.key, g.rows.length, g.folded]),
    [['again', 1, false], ['team', 1, false], ['owners', 1, true], ['bots', 1, true]]);
  assert.equal(waitingOnMe(rows, team), 2);
});
