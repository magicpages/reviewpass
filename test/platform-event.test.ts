/**
 * What each host's event payloads mean to the entry point, and how the host is
 * chosen. The Forgejo payloads are trimmed copies of what a Forgejo 15 runner
 * wrote to GITHUB_EVENT_PATH.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseTrigger, type EventPayload } from '../src/platform/event.js';
import { detectPlatform } from '../src/platform/select.js';
import { forgejoApiUrl } from '../src/forgejo/client.js';
import { resolveForgejoIdentity } from '../src/forgejo/identity.js';
import { actionFor } from '../src/respond.js';

const repository = (push: boolean) => ({ full_name: 'owner/demo', permissions: { admin: false, pull: true, push } });

const forgejoIssueComment = (over: Partial<EventPayload> = {}): EventPayload => ({
  action: 'created',
  is_pull: true,
  comment: { id: 24, body: '@reviewpass review', html_url: 'http://f.test/owner/demo/pulls/3#issuecomment-24', user: { login: 'dev' } },
  issue: { number: 3, pull_request: { merged: false } },
  repository: repository(true),
  sender: { login: 'dev' },
  ...over,
});

describe('Forgejo events', () => {
  test('a comment on a pull request carries its number, author and body', () => {
    const t = parseTrigger('forgejo', 'issue_comment', forgejoIssueComment());
    assert.equal(t.prNumber, 3);
    assert.equal(t.actor, 'dev');
    assert.deepEqual(t.comment, { id: 24, body: '@reviewpass review', author: 'dev' });
    assert.equal(t.skip, undefined);
  });

  test('every pull request comment is a possible answer, because a thread reply looks the same', () => {
    const t = parseTrigger('forgejo', 'issue_comment', forgejoIssueComment());
    assert.deepEqual(t.answer, {});
  });

  test('a comment on a plain issue is skipped', () => {
    const t = parseTrigger('forgejo', 'issue_comment', forgejoIssueComment({ is_pull: false, issue: { number: 3 } }));
    assert.match(t.skip ?? '', /issue, not a pull request/);
  });

  test('an edited or deleted comment is skipped', () => {
    for (const action of ['edited', 'deleted']) {
      assert.match(parseTrigger('forgejo', 'issue_comment', forgejoIssueComment({ action })).skip ?? '', new RegExp(action));
    }
  });

  test('a commenter without write access cannot start a review', () => {
    const t = parseTrigger('forgejo', 'issue_comment', forgejoIssueComment({ repository: repository(false) }));
    assert.match(t.skip ?? '', /dev does not have write access/);
    assert.equal(parseTrigger('forgejo', 'issue_comment', forgejoIssueComment({ repository: { full_name: 'owner/demo' } })).skip !== undefined, true,
      'no permissions in the payload means no proof of access');
  });

  test('a submitted review has no comment, so every waiting thread is a candidate', () => {
    const t = parseTrigger('forgejo', 'pull_request_review_comment', {
      action: 'reviewed', number: 3, review: { type: 'pull_request_review_comment', content: 'x' },
      pull_request: { number: 3 }, repository: repository(true), sender: { login: 'dev' },
    });
    assert.equal(t.prNumber, 3);
    assert.equal(t.actor, 'dev');
    assert.equal(t.comment, undefined);
    assert.deepEqual(t.answer, {});
    assert.equal(t.skip, undefined);
  });

  test('a review on a pull request from someone without write access is skipped', () => {
    // Forgejo builds `repository.permissions` from the pull request's author on
    // this event, so it says something about the reviewer only when they wrote
    // the pull request - and the review webhook really does report the author
    // as both.
    const t = parseTrigger('forgejo', 'pull_request_review_comment', {
      pull_request: { number: 3, user: { login: 'drive-by' } }, repository: repository(false), sender: { login: 'drive-by' },
    });
    assert.match(t.skip ?? '', /drive-by does not have write access/);
    assert.equal(t.answer, undefined);
  });

  test('a review from somebody else is not judged by the pull request author', () => {
    // The author of the pull request is a contributor with no push access; the
    // maintainer reviewing it has it. Reading `repository.permissions` here
    // would skip the maintainer's review on the author's standing.
    const t = parseTrigger('forgejo', 'pull_request_review_comment', {
      pull_request: { number: 3, user: { login: 'contributor' } }, repository: repository(false), sender: { login: 'maintainer' },
    });
    assert.equal(t.skip, undefined);
    assert.deepEqual(t.answer, {});
    assert.equal(t.actor, 'maintainer');
  });

  test('a pull_request event reads the number, and its permissions block is not consulted', () => {
    const t = parseTrigger('forgejo', 'pull_request', {
      action: 'synchronized', number: 3, pull_request: { number: 3, head: { repo: { full_name: 'owner/demo' } } },
      repository: repository(false), sender: { login: 'dev' },
    });
    assert.equal(t.prNumber, 3);
    assert.equal(t.skip, undefined, 'on this event the block describes the repository, not the sender');
    assert.equal(t.answer, undefined);
  });

  test('a push carries its sender, so our own push is not reviewed again', () => {
    const t = parseTrigger('forgejo', 'pull_request', {
      action: 'synchronize', number: 3,
      pull_request: { number: 3, head: { repo: { full_name: 'owner/demo' } }, user: { login: 'author' } },
      repository: repository(true), sender: { login: 'reviewpass' },
    });
    assert.equal(t.actor, 'reviewpass');
  });

  test('a pull request from a fork is skipped', () => {
    const t = parseTrigger('forgejo', 'pull_request', {
      pull_request: { number: 3, head: { repo: { full_name: 'stranger/demo' } } }, repository: repository(true),
    });
    assert.match(t.skip ?? '', /fork/);
  });
});

describe('GitHub events keep their meaning', () => {
  test('a top-level review comment starts a thread and answers nothing', () => {
    const t = parseTrigger('github', 'pull_request_review_comment', {
      pull_request: { number: 8 }, comment: { id: 5, body: 'nit', user: { login: 'a' } },
    });
    assert.equal(t.prNumber, 8);
    assert.equal(t.startsThread, true);
    assert.equal(t.answer, undefined);
    assert.equal(t.threadRootId, 5);
  });

  test('a reply names the thread root it belongs to', () => {
    const t = parseTrigger('github', 'pull_request_review_comment', {
      pull_request: { number: 8 }, comment: { id: 6, in_reply_to_id: 5, body: 'why?', user: { login: 'a' } },
    });
    assert.deepEqual(t.answer, { commentId: 5 });
    assert.equal(t.startsThread, false);
    assert.equal(t.threadRootId, 5);
  });

  test('an issue comment reads its pull request number from the issue', () => {
    const t = parseTrigger('github', 'issue_comment', { issue: { number: 12, pull_request: {} }, comment: { id: 1, body: '@reviewpass review', user: { login: 'm' } } });
    assert.equal(t.prNumber, 12);
    assert.equal(t.actor, 'm');
    assert.equal(t.threadRootId, undefined);
    assert.equal(t.startsThread, false);
  });
});

describe('choosing the host', () => {
  test('Forgejo Actions is recognised by its own variable', () => {
    assert.equal(detectPlatform('auto', { FORGEJO_ACTIONS: 'true' }), 'forgejo');
    assert.equal(detectPlatform('', { FORGEJO_ACTIONS: 'true' }), 'forgejo');
    assert.equal(detectPlatform(undefined, { FORGEJO_ACTIONS: 'true' }), 'forgejo');
  });

  test('anything that is not clearly Forgejo is GitHub', () => {
    assert.equal(detectPlatform('auto', {}), 'github');
    assert.equal(detectPlatform('', { GITHUB_ACTIONS: 'true' }), 'github');
    assert.equal(detectPlatform('auto', { FORGEJO_ACTIONS: 'false' }), 'github');
  });

  test('an explicit choice beats the environment', () => {
    assert.equal(detectPlatform('github', { FORGEJO_ACTIONS: 'true' }), 'github');
    assert.equal(detectPlatform(' Forgejo ', {}), 'forgejo');
  });

  test('a misspelled choice fails loudly', () => {
    assert.throws(() => detectPlatform('gitea', {}), /Unknown platform "gitea"/);
  });

  test('the API root comes from the runner, whichever variable it set', () => {
    assert.equal(forgejoApiUrl({ GITHUB_API_URL: 'https://git.example/api/v1/' }), 'https://git.example/api/v1');
    assert.equal(forgejoApiUrl({ GITHUB_API_URL: '', GITHUB_SERVER_URL: 'https://git.example/' }), 'https://git.example/api/v1');
    assert.equal(forgejoApiUrl({ GITHUB_API_URL: 'https://api.github.com', GITHUB_SERVER_URL: 'https://git.example' }), 'https://git.example/api/v1',
      'a GitHub API root left in the environment is not Forgejo');
  });
});

describe('the reviewer account on Forgejo', () => {
  test('App inputs are refused instead of silently ignored', async () => {
    await assert.rejects(resolveForgejoIdentity({ token: 't', appId: '123', privateKey: '' }), /GitHub App inputs/);
    await assert.rejects(resolveForgejoIdentity({ token: 't', privateKey: 'pem' }), /GitHub App inputs/);
  });

  test('with no token at all there is nothing to post as', async () => {
    await assert.rejects(resolveForgejoIdentity({}), /No credentials: set forgejo-token/);
  });
});

describe('answering without a thread resolve API', () => {
  test('every outcome is answered with a reply and nothing is resolved', () => {
    assert.deepEqual(actionFor('fixed', false), { reply: true, resolve: false, remember: false });
    assert.deepEqual(actionFor('concede', false), { reply: true, resolve: false, remember: true });
    assert.deepEqual(actionFor('hold', false), { reply: true, resolve: false, remember: false });
  });

  test('on GitHub a fix is still resolved quietly', () => {
    assert.deepEqual(actionFor('fixed'), { reply: false, resolve: true, remember: false });
  });
});
