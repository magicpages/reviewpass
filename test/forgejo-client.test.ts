/**
 * The Forgejo client against a stand-in server. The shapes below were captured
 * from a Forgejo 15 instance; what each test pins is a place where Forgejo's
 * API differs from GitHub's and a plausible-looking request would fail silently.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ForgejoClient, ForgejoError } from '../src/forgejo/client.js';
import type { Finding } from '../src/types.js';

interface Call { method: string; path: string; body?: Record<string, unknown> }
type Reply = { status?: number; json?: unknown; text?: string };

/** A fetch that answers from `routes` (first match wins) and records every request. */
function fakeForgejo(routes: [method: string, path: RegExp, reply: Reply | ((c: Call) => Reply)][]) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname.replace('/api/v1/repos/o/r', '') + url.search,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const route = routes.find(([m, re]) => m === call.method && re.test(call.path));
    if (!route) return new Response(JSON.stringify({ message: `no route for ${call.method} ${call.path}` }), { status: 404 });
    const reply = typeof route[2] === 'function' ? route[2](call) : route[2];
    const body = reply.text ?? JSON.stringify(reply.json ?? {});
    return new Response(body, { status: reply.status ?? 200, headers: { 'x-total-count': '0' } });
  };
  const client = new ForgejoClient({
    token: 'secret', apiUrl: 'http://forgejo.test/api/v1', owner: 'o', repo: 'r', selfLogin: 'reviewpass', fetch: fetchImpl,
  });
  return { client, calls };
}

const finding = (over: Partial<Finding> = {}): Finding => ({
  path: 'src/a.ts', startLine: 3, endLine: 3, severity: 'major', category: 'correctness',
  title: 'Off by one', body: 'The loop reads one past the end.', fingerprint: 'a1b2c3d4e5f6', ...over,
});

describe('requests carry the token Forgejo expects', () => {
  test('Authorization uses the token scheme', async () => {
    let seen = '';
    const fetchImpl: typeof fetch = async (_url, init) => {
      seen = new Headers(init?.headers).get('authorization') ?? '';
      return new Response('{"login":"reviewpass"}');
    };
    const client = new ForgejoClient({ token: 'secret', apiUrl: 'http://x/api/v1', owner: 'o', repo: 'r', fetch: fetchImpl });
    assert.equal(await client.whoami(), 'reviewpass');
    assert.equal(seen, 'token secret');
  });
});

describe('loading a pull request', () => {
  const pull = {
    number: 4, title: 'Add total', body: 'Sums a list.', state: 'open', merged: false, merge_base: 'base111',
    user: { login: 'dev' }, base: { ref: 'main', sha: 'base222' }, head: { ref: 'feat/x', sha: 'head333' },
  };
  const files = [
    { filename: 'src/total.ts', status: 'added', additions: 3, deletions: 0 },
    { filename: 'src/old.ts', status: 'deleted', additions: 0, deletions: 2 },
    { filename: 'src/edit.ts', status: 'changed', additions: 1, deletions: 1 },
  ];
  const diff = [
    'diff --git a/src/total.ts b/src/total.ts', 'new file mode 100644', 'index 0000000..1111111',
    '--- /dev/null', '+++ b/src/total.ts', '@@ -0,0 +1,3 @@', '+a', '+b', '+c',
    'diff --git a/src/old.ts b/src/old.ts', 'deleted file mode 100644',
    '--- a/src/old.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-x', '-y',
    'diff --git a/src/edit.ts b/src/edit.ts', 'index 1..2 100644',
    '--- a/src/edit.ts', '+++ b/src/edit.ts', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new', '',
  ].join('\n');

  const routes: Parameters<typeof fakeForgejo>[0] = [
    ['GET', /^\/pulls\/4$/, { json: pull }],
    ['GET', /^\/pulls\/4\/files/, { json: files }],
    ['GET', /^\/pulls\/4\.diff/, { text: diff }],
    ['GET', /^\/pulls\/4\/reviews/, { json: [] }],
    ['GET', /^\/issues\/4\/comments/, { json: [] }],
  ];

  test('patches are cut from the diff and statuses are translated', async () => {
    const { client } = fakeForgejo(routes);
    const ctx = await client.loadPullRequest(4, false);
    assert.equal(ctx.baseSha, 'base111', 'the merge base, so the diff matches what the page shows');
    assert.equal(ctx.headSha, 'head333');
    assert.equal(ctx.author, 'dev');
    const byPath = new Map(ctx.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('src/total.ts')?.status, 'added');
    assert.deepEqual(byPath.get('src/total.ts')?.addedLines, [1, 2, 3]);
    assert.equal(byPath.get('src/old.ts')?.status, 'removed');
    assert.equal(byPath.get('src/edit.ts')?.status, 'modified');
    assert.deepEqual(byPath.get('src/edit.ts')?.addedLines, [2]);
    assert.ok(byPath.get('src/edit.ts')?.patch?.startsWith('@@ -1,2 +1,2 @@'));
  });

  test('an incremental review takes its file list from the comparison and falls back when that fails', async () => {
    const prior = '<!-- reviewpass:walkthrough -->\n<!-- reviewpass:sha:abc1234 -->';
    const withPrior = (cmp: Reply): Parameters<typeof fakeForgejo>[0] => [
      ['GET', /^\/compare\//, cmp],
      ['GET', /^\/issues\/4\/comments/, { json: [{ id: 9, body: prior }] }],
      ...routes,
    ];

    const ok = fakeForgejo(withPrior({ json: { files: [{ filename: 'src/edit.ts' }] } }));
    const narrowed = await ok.client.loadPullRequest(4, true);
    assert.equal(narrowed.isIncremental, true);
    assert.equal(narrowed.reviewedFrom, 'abc1234');
    assert.deepEqual(narrowed.files.map((f) => f.path), ['src/edit.ts']);
    assert.ok(ok.calls.some((c) => c.path === '/compare/abc1234...head333'));

    const gone = fakeForgejo(withPrior({ status: 404, json: { message: 'commit does not exist' } }));
    const full = await gone.client.loadPullRequest(4, true);
    assert.equal(full.isIncremental, false, 'a force push removes the last reviewed commit');
    assert.equal(full.files.length, 3);
  });

  test('replaying a past commit is refused', async () => {
    const { client } = fakeForgejo(routes);
    await assert.rejects(client.loadPullRequest(4, false, 'deadbeef'), /not supported on Forgejo/);
  });
});

describe('submitting a review', () => {
  const plan = (n: number) => ({
    anchored: Array.from({ length: n }, (_, i) => ({ path: 'src/a.ts', body: `finding ${i}`, line: i + 1, side: 'RIGHT' as const })),
    unanchored: [],
  });
  const reviewRoute = (reply: Reply | ((c: Call) => Reply)): Parameters<typeof fakeForgejo>[0] => [['POST', /^\/pulls\/4\/reviews$/, reply]];

  test('inline comments go in one request, anchored by new_position', async () => {
    const { client, calls } = fakeForgejo(reviewRoute({ json: { id: 1 } }));
    const out = await client.submitReview(4, 'head333', plan(2), 'Two findings.', 'REQUEST_CHANGES');
    assert.deepEqual(out, { posted: 2, degraded: false });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.body, {
      commit_id: 'head333', event: 'REQUEST_CHANGES', body: 'Two findings.',
      comments: [
        { path: 'src/a.ts', body: 'finding 0', new_position: 1 },
        { path: 'src/a.ts', body: 'finding 1', new_position: 2 },
      ],
    });
  });

  test('APPROVE is sent as APPROVED, the only spelling Forgejo acts on', async () => {
    const { client, calls } = fakeForgejo(reviewRoute({ json: { id: 1 } }));
    await client.submitReview(4, 'head333', plan(0), 'Looks good.', 'APPROVE');
    assert.equal(calls[0]!.body?.event, 'APPROVED');
    assert.equal('comments' in calls[0]!.body!, false, 'no empty comments array');
  });

  test('comments past the inline limit move into the review body', async () => {
    const { client, calls } = fakeForgejo(reviewRoute({ json: { id: 1 } }));
    const out = await client.submitReview(4, 'head333', plan(27), 'Many.', 'COMMENT');
    assert.deepEqual(out, { posted: 25, degraded: true });
    assert.equal((calls[0]!.body?.comments as unknown[]).length, 25);
    assert.match(String(calls[0]!.body?.body), /2 further findings/);
    assert.match(String(calls[0]!.body?.body), /finding 26/);
  });

  test('a verdict on our own pull request keeps the comments as a plain review', async () => {
    const { client, calls } = fakeForgejo(reviewRoute((c) =>
      c.body?.event === 'COMMENT'
        ? { json: { id: 1 } }
        : { status: 422, json: { message: 'approve your own pull is not allowed' } }));
    const out = await client.submitReview(4, 'head333', plan(1), 'Fine.', 'APPROVE');
    assert.deepEqual(out, { posted: 1, degraded: false });
    assert.deepEqual(calls.map((c) => c.body?.event), ['APPROVED', 'COMMENT']);
    assert.equal((calls[1]!.body?.comments as unknown[]).length, 1);
  });

  test('when inline comments are refused the findings still reach the body', async () => {
    const { client, calls } = fakeForgejo(reviewRoute((c) =>
      c.body?.comments ? { status: 500, json: { message: 'boom' } } : { json: { id: 1 } }));
    const out = await client.submitReview(4, 'head333', plan(1), 'One.', 'REQUEST_CHANGES');
    assert.deepEqual(out, { posted: 0, degraded: true });
    assert.equal(calls[1]!.body?.event, 'REQUEST_CHANGES');
    assert.match(String(calls[1]!.body?.body), /finding 0/);
  });

  test('a finding on a range is sent on its last line and says where it starts', async () => {
    const { client, calls } = fakeForgejo(reviewRoute({ json: { id: 1 } }));
    const diffLines = new Map([['src/a.ts', new Set([1, 2, 3, 4, 5])]]);
    const out = client.planComments([finding({ startLine: 2, endLine: 4 })], diffLines);
    assert.equal(out.anchored.length, 1);
    assert.match(out.anchored[0]!.body, /Lines 2-4/);
    assert.match(out.anchored[0]!.body, /reviewpass:finding:a1b2c3d4e5f6/);

    await client.submitReview(4, 'head333', out, 'One.', 'COMMENT');
    const sent = (calls[0]!.body?.comments as Record<string, unknown>[])[0]!;
    assert.deepEqual(Object.keys(sent).sort(), ['body', 'new_position', 'path'], 'Forgejo comments cover one line');
    assert.equal(sent.new_position, 4);
  });

  test('a finding outside the diff is not anchored', () => {
    const { client } = fakeForgejo([]);
    const out = client.planComments([finding({ startLine: 40, endLine: 40 })], new Map([['src/a.ts', new Set([1, 2])]]));
    assert.equal(out.anchored.length, 0);
    assert.equal(out.unanchored.length, 1);
  });
});

describe('what reviewpass has already said', () => {
  const reviews = [
    { id: 11, user: { login: 'reviewpass' }, state: 'COMMENT', body: 'Summary\n<!-- reviewpass:finding:bbbb2222 -->', comments_count: 1 },
    { id: 12, user: { login: 'reviewpass' }, state: 'REQUEST_CHANGES', body: '', comments_count: 1 },
    { id: 13, user: { login: 'dev' }, state: 'COMMENT', body: 'nit', comments_count: 0 },
  ];
  const comments11 = [{ id: 21, pull_request_review_id: 11, path: 'src/a.ts', position: 3, original_position: 3, body: 'x\n<!-- reviewpass:finding:aaaa1111 -->', user: { login: 'reviewpass' }, resolver: null }];
  const comments12 = [{ id: 31, pull_request_review_id: 12, path: 'src/b.ts', position: 2, original_position: 2, body: 'y\n<!-- reviewpass:finding:cccc3333 -->', user: { login: 'reviewpass' }, resolver: { login: 'dev' } }];
  const issueComments = [
    { id: 40, body: 'unrelated' },
    { id: 41, body: '<!-- reviewpass:walkthrough -->\n<!-- reviewpass:sha:0123abc -->\nWalkthrough' },
  ];
  const routes: Parameters<typeof fakeForgejo>[0] = [
    ['GET', /^\/pulls\/4\/reviews\/11\/comments/, { json: comments11 }],
    ['GET', /^\/pulls\/4\/reviews\/12\/comments/, { json: comments12 }],
    ['GET', /^\/pulls\/4\/reviews(\?|$)/, { json: reviews }],
    ['GET', /^\/issues\/4\/comments/, { json: issueComments }],
  ];

  test('markers are read from inline comments, review bodies and the walkthrough', async () => {
    const { client, calls } = fakeForgejo(routes);
    const got = await client.loadExistingReview(4);
    assert.deepEqual([...got.fingerprints].sort(), ['aaaa1111', 'bbbb2222', 'cccc3333']);
    assert.equal(got.walkthroughCommentId, 41);
    assert.equal(got.lastReviewedSha, '0123abc');
    assert.equal(got.openFindings, 1, 'the thread dev resolved no longer counts');
    assert.equal(calls.filter((c) => /reviews\/13\/comments/.test(c.path)).length, 0, 'a review with no comments is not fetched');
  });
});

describe('answering a reply', () => {
  const reviews = [{ id: 11, user: { login: 'reviewpass' }, state: 'COMMENT', body: '', comments_count: 2 }];
  const thread = (extra: object[] = []) => [
    { id: 21, pull_request_review_id: 11, path: 'src/a.ts', position: 3, original_position: 3, body: 'Use a constant.\n<!-- reviewpass:finding:aaaa1111 -->', user: { login: 'reviewpass' }, resolver: null, html_url: 'http://forgejo.test/o/r/pulls/4/files#issuecomment-21' },
    { id: 25, pull_request_review_id: 11, path: 'src/a.ts', position: 3, original_position: 3, body: 'It is intentional.', user: { login: 'dev' }, resolver: null },
    ...extra,
  ];
  const routes = (conversation: object[], comments: object[]): Parameters<typeof fakeForgejo>[0] => [
    ['GET', /^\/pulls\/4\/reviews\/11\/comments/, { json: comments }],
    ['GET', /^\/pulls\/4\/reviews(\?|$)/, { json: reviews }],
    ['GET', /^\/issues\/4\/comments/, { json: conversation }],
    ['POST', /^\/issues\/4\/comments$/, { json: { id: 99 } }],
  ];

  test('a person answered last, so the thread is open for a reply', async () => {
    const { client } = fakeForgejo(routes([], thread()));
    const open = await client.openRebuttals(4);
    assert.equal(open.length, 1);
    assert.equal(open[0]!.fingerprint, 'aaaa1111');
    assert.equal(open[0]!.rootCommentId, 21);
    assert.equal(open[0]!.finding, 'Use a constant.');
    assert.deepEqual(open[0]!.replies.map((r) => [r.id, r.author, r.body]), [[25, 'dev', 'It is intentional.']]);
  });

  test('the reply goes to the conversation, linked and marked so it is not answered twice', async () => {
    const { client, calls } = fakeForgejo(routes([], thread()));
    const [rebuttal] = await client.openRebuttals(4);
    await client.replyInThread(4, rebuttal!, 'Fair, leaving it open.');
    const post = calls.find((c) => c.method === 'POST')!;
    assert.match(String(post.body?.body), /reviewpass:reply:21:25/);
    assert.match(String(post.body?.body), /In reply to @dev/);
    assert.match(String(post.body?.body), /issuecomment-21/);
    assert.match(String(post.body?.body), /Fair, leaving it open\./);
  });

  test('a reply already answered in the conversation is skipped', async () => {
    const answered = [{ id: 50, user: { login: 'reviewpass' }, body: '<!-- reviewpass:reply:21:25 -->\nIn reply to @dev' }];
    const { client } = fakeForgejo(routes(answered, thread()));
    assert.deepEqual(await client.openRebuttals(4), []);
  });

  test('a newer human reply after our answer opens the thread again', async () => {
    const answered = [{ id: 50, user: { login: 'reviewpass' }, body: '<!-- reviewpass:reply:21:25 -->\nIn reply to @dev' }];
    const later = [{ id: 60, pull_request_review_id: 11, path: 'src/a.ts', position: 3, original_position: 3, body: 'Still disagree.', user: { login: 'dev' }, resolver: null }];
    const { client } = fakeForgejo(routes(answered, thread(later)));
    const open = await client.openRebuttals(4);
    assert.equal(open.length, 1);
    assert.equal(open[0]!.replies.at(-1)!.id, 60);
  });

  test('a resolved thread and a thread we spoke last in stay closed', async () => {
    const resolved = thread().map((c, i) => (i === 0 ? { ...c, resolver: { login: 'dev' } } : c));
    assert.deepEqual(await fakeForgejo(routes([], resolved)).client.openRebuttals(4), []);

    const ours = thread([{ id: 70, pull_request_review_id: 11, path: 'src/a.ts', position: 3, original_position: 3, body: 'ok', user: { login: 'reviewpass' }, resolver: null }]);
    assert.deepEqual(await fakeForgejo(routes([], ours)).client.openRebuttals(4), []);
  });

  test('threads cannot be resolved here, and saying so is not an error', async () => {
    const { client } = fakeForgejo([]);
    assert.equal(client.canResolveThreads, false);
    assert.equal(await client.resolveThreads(), 0);
  });

  test('a finding this review no longer raises stops counting as open', async () => {
    // Nothing is resolved on Forgejo, so a thread stays open in the UI forever.
    // Counting it as open forever would report a fixed finding as outstanding on
    // every later review and keep a clean one from approving. Two threads, one
    // of them gone: the count says one is left, and nothing is posted.
    const two = thread([
      { id: 61, pull_request_review_id: 11, path: 'src/b.ts', position: 4, original_position: 4, body: 'Other.\n<!-- reviewpass:finding:bbbb2222 -->', user: { login: 'reviewpass' }, resolver: null },
    ]);
    const { client, calls } = fakeForgejo(routes([], two));
    assert.equal(await client.resolveThreads(4, new Set(['aaaa1111'])), 1);
    assert.equal(calls.filter((c) => c.method !== 'GET').length, 0, 'no resolve call exists, so none is attempted');
  });

  test('a thread somebody else already closed is not counted twice', async () => {
    const resolved = thread().map((c, i) => (i === 0 ? { ...c, resolver: { login: 'dev' } } : c));
    const { client } = fakeForgejo(routes([], resolved));
    assert.equal(await client.resolveThreads(4, new Set(['aaaa1111'])), 0);
  });
});

describe('the walkthrough comment', () => {
  test('is created once, then updated in place', async () => {
    const conversation: { id: number; body: string }[] = [];
    const { client, calls } = fakeForgejo([
      ['GET', /^\/issues\/4\/comments/, () => ({ json: conversation })],
      ['POST', /^\/issues\/4\/comments$/, (c) => { conversation.push({ id: 7, body: String(c.body?.body) }); return { json: { id: 7 } }; }],
      ['PATCH', /^\/issues\/comments\/7$/, { json: { id: 7 } }],
    ]);
    const body = '<!-- reviewpass:walkthrough -->\nfirst';
    assert.equal(await client.upsertWalkthrough(4, body), 7);
    assert.equal(await client.upsertWalkthrough(4, `${body} again`), 7);
    assert.deepEqual(calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`), ['POST /issues/4/comments', 'PATCH /issues/comments/7']);
  });
});

describe('the commit status that stands in for a check run', () => {
  const statusRoute: Parameters<typeof fakeForgejo>[0] = [['POST', /^\/statuses\/head333$/, { json: {} }]];

  test('pending while reviewing, then the verdict, on the same commit and context', async () => {
    const { client, calls } = fakeForgejo(statusRoute);
    const id = await client.startCheck('head333', 'http://forgejo.test/o/r/actions/runs/1');
    assert.ok(id);
    await client.finishCheck(id!, 'success', 'Reviewed', '2 findings,\nno blockers.');
    assert.deepEqual(calls.map((c) => c.body), [
      { context: 'reviewpass', state: 'pending', description: 'Reviewing', target_url: 'http://forgejo.test/o/r/actions/runs/1' },
      { context: 'reviewpass', state: 'success', description: 'Reviewed: 2 findings, no blockers.', target_url: 'http://forgejo.test/o/r/actions/runs/1' },
    ]);
  });

  test('neutral becomes warning, which is the state Forgejo has for it', async () => {
    const { client, calls } = fakeForgejo(statusRoute);
    const id = await client.startCheck('head333');
    await client.finishCheck(id!, 'neutral', 'Reviewed', 'with caveats');
    assert.equal(calls[1]!.body?.state, 'warning');
  });

  test('a token that cannot write statuses leaves the review to proceed', async () => {
    const { client } = fakeForgejo([['POST', /^\/statuses\//, { status: 403, json: { message: 'forbidden' } }]]);
    assert.equal(await client.startCheck('head333'), undefined);
  });
});

describe('errors', () => {
  test('a failed request carries the status and the server message', async () => {
    const { client } = fakeForgejo([['GET', /^\/pulls\/9$/, { status: 404, json: { message: 'pull does not exist' } }]]);
    await assert.rejects(client.loadPullRequest(9, false), (e: unknown) =>
      e instanceof ForgejoError && e.status === 404 && /pull does not exist/.test(e.message));
  });

  test('dismissing a review without admin rights is logged and does not throw', async () => {
    const { client } = fakeForgejo([
      ['GET', /^\/pulls\/4\/reviews/, { json: [{ id: 12, user: { login: 'reviewpass' }, state: 'REQUEST_CHANGES', dismissed: false, body: '' }] }],
      ['POST', /dismissals$/, { status: 403, json: { message: 'Must be repo admin' } }],
    ]);
    const original = console.error;
    console.error = () => {};
    try {
      assert.equal(await client.dismissStaleReviews(4, 'Superseded'), 0);
    } finally {
      console.error = original;
    }
  });
});
