/** The pure mapping rules of the Forgejo client. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffByPath, forgejoReviewEvent, forgejoStatusState, groupThreads, replyMarker, REPLY_MARKER_RE } from '../src/forgejo/map.js';
import { FINDING_RE, isWalkthroughComment } from '../src/platform/common.js';

test('verbs map to the spellings Forgejo acts on', () => {
  assert.equal(forgejoReviewEvent('APPROVE'), 'APPROVED');
  assert.equal(forgejoReviewEvent('REQUEST_CHANGES'), 'REQUEST_CHANGES');
  assert.equal(forgejoReviewEvent('COMMENT'), 'COMMENT');
  assert.equal(forgejoStatusState('neutral'), 'warning');
  assert.equal(forgejoStatusState('success'), 'success');
  assert.equal(forgejoStatusState('failure'), 'failure');
});

test('comments of one review on one line form a conversation, and a resolved root closes it', () => {
  const c = (id: number, review: number, path: string, position: number, extra: object = {}) =>
    ({ id, pull_request_review_id: review, path, position, original_position: position, ...extra });
  const threads = groupThreads([
    c(30, 1, 'a.ts', 3, { resolver: { login: 'dev' } }),
    c(35, 1, 'a.ts', 3),
    c(31, 1, 'a.ts', 9),
    c(32, 2, 'a.ts', 3),
  ]);
  assert.equal(threads.length, 3, 'another line and another review are other conversations');
  const first = threads.find((t) => t.reviewId === 1 && t.line === 3)!;
  assert.deepEqual(first.comments.map((x) => x.id), [30, 35]);
  assert.equal(first.resolved, true);
  assert.equal(threads.find((t) => t.line === 9)!.resolved, false);
});

test('a comment whose line moved on is still grouped by where it started', () => {
  const [t] = groupThreads([{ id: 1, pull_request_review_id: 1, path: 'a.ts', position: 0, original_position: 7 }]);
  assert.equal(t!.line, 7);
});

test('patches are keyed by new path, including quoted and renamed files', () => {
  const diff = [
    'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"', 'index 1..2 100644',
    '--- "a/caf\\303\\251.ts"', '+++ "b/caf\\303\\251.ts"', '@@ -1 +1 @@', '-a', '+b',
    'diff --git a/old.ts b/new.ts', 'similarity index 90%', 'rename from old.ts', 'rename to new.ts',
    '--- a/old.ts', '+++ b/new.ts', '@@ -1 +1 @@', '-c', '+d',
    'diff --git a/pic.png b/pic.png', 'Binary files a/pic.png and b/pic.png differ',
    'diff --git a/mode.sh b/mode.sh', 'old mode 100644', 'new mode 100755', '',
  ].join('\n');
  const got = diffByPath(diff);
  assert.deepEqual([...got.keys()], ['café.ts', 'new.ts']);
  assert.equal(got.get('café.ts'), '@@ -1 +1 @@\n-a\n+b');
  assert.equal(got.get('new.ts'), '@@ -1 +1 @@\n-c\n+d');
});

test('reply markers round-trip, and the walkthrough and finding markers are read as before', () => {
  const body = `x\n${replyMarker(21, 25)}\n${replyMarker(21, 40)}`;
  assert.deepEqual([...body.matchAll(REPLY_MARKER_RE)].map((m) => [m[1], m[2]]), [['21', '25'], ['21', '40']]);
  assert.equal(FINDING_RE.exec('hi <!-- reviewpass:finding:abc123 -->')?.[1], 'abc123');
  assert.equal(isWalkthroughComment('<!-- reviewpass:walkthrough -->'), true);
  assert.equal(isWalkthroughComment('a plain comment'), false);
});
