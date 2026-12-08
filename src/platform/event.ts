import type { PlatformKind } from './index.js';

/**
 * What an Actions event payload means to this tool.
 *
 * The three events reviewpass listens to carry different payloads on GitHub and
 * on Forgejo, and the entry point should not know which is which. It asks for a
 * `Trigger` and decides what to do from that.
 */
interface Person { login?: string; type?: string }

export interface EventPayload {
  action?: string;
  number?: number;
  is_pull?: boolean;
  sender?: Person;
  pull_request?: {
    number?: number;
    head?: { repo?: { full_name?: string } | null };
    user?: Person;
  };
  issue?: { number?: number; pull_request?: unknown };
  comment?: { id?: number; body?: string; html_url?: string; in_reply_to_id?: number; user?: Person };
  review?: { type?: string; content?: string };
  repository?: { full_name?: string; permissions?: { admin?: boolean; push?: boolean } };
}

export interface Trigger {
  prNumber?: number;
  /** Who caused the event, so a run started by our own comment can stop. */
  actor?: string;
  comment?: { id?: number; body?: string; author: string };
  /**
   * The root of the review thread the comment belongs to, where the host says
   * so. Replies to a command go there.
   */
  threadRootId?: number;
  /**
   * The event is a person speaking in a review thread, so the thread should be
   * answered. `commentId` names the comment when the payload has one; without
   * it every unanswered thread is a candidate.
   */
  answer?: { commentId?: number };
  /** A review comment that starts a thread, which nobody has to answer. */
  startsThread?: boolean;
  /** Why this event must not be acted on at all. */
  skip?: string;
}

export function parseTrigger(platform: PlatformKind, eventName: string, payload: EventPayload): Trigger {
  return platform === 'forgejo' ? forgejoTrigger(eventName, payload) : githubTrigger(eventName, payload);
}

function githubTrigger(eventName: string, p: EventPayload): Trigger {
  const c = p.comment;
  const isReviewComment = eventName === 'pull_request_review_comment';
  return {
    prNumber: p.pull_request?.number ?? p.issue?.number,
    actor: c?.user?.login,
    comment: c ? { id: c.id, body: c.body, author: c.user?.login ?? 'unknown' } : undefined,
    threadRootId: isReviewComment && c?.id ? (c.in_reply_to_id ?? c.id) : undefined,
    answer: isReviewComment && c?.in_reply_to_id ? { commentId: c.in_reply_to_id } : undefined,
    startsThread: isReviewComment && !c?.in_reply_to_id,
  };
}

/**
 * Forgejo's payloads, which are Gitea's.
 *
 *  - `issue_comment` also reports a reply inside a review thread. The payload is
 *    indistinguishable from a comment in the conversation: no path, no line, no
 *    parent id.
 *  - `pull_request_review_comment` fires when a review of type "comment" is
 *    submitted and carries the review, not the comments in it.
 *  - Neither has `author_association`. For these two events
 *    `repository.permissions` describes the sender, which is what decides
 *    whether a comment may start a review. On `pull_request` it does not
 *    describe the sender and is not consulted.
 */
function forgejoTrigger(eventName: string, p: EventPayload): Trigger {
  switch (eventName) {
    case 'issue_comment': {
      const c = p.comment;
      const prNumber = p.issue?.number;
      const actor = c?.user?.login ?? p.sender?.login;
      const base: Trigger = {
        prNumber,
        actor,
        comment: c ? { id: c.id, body: c.body, author: actor ?? 'unknown' } : undefined,
      };
      if (p.action && p.action !== 'created') return { ...base, skip: `the comment was ${p.action}, not created` };
      if (!p.is_pull && !p.issue?.pull_request) return { ...base, skip: 'the comment is on an issue, not a pull request' };
      if (!canWrite(p)) return { ...base, skip: `${actor ?? 'the commenter'} does not have write access` };
      // A reply inside a review thread arrives exactly like a comment in the
      // conversation: same html_url shape, no path, no parent id. Every comment
      // therefore counts as a possible answer, and the respond pass finds the
      // threads that are waiting on us.
      return { ...base, answer: {} };
    }
    case 'pull_request_review_comment':
    case 'pull_request_review': {
      const actor = p.sender?.login;
      const base: Trigger = { prNumber: p.pull_request?.number, actor, answer: {} };
      // Forgejo fills `repository.permissions` from the pull request's author on
      // these two events, not from the reviewer (`webhook.PullRequestReview`
      // passes `review.Issue.Poster`). Consulting it for anyone else answers a
      // question nobody asked: a reviewer with write access on somebody else's
      // pull request would be judged by the author's permissions. So it decides
      // only when the reviewer is the author, and otherwise the review is left
      // to run as it does on GitHub, where this event carries no permissions at
      // all.
      const reviewerIsAuthor = actor !== undefined && p.pull_request?.user?.login === actor;
      if (reviewerIsAuthor && !canWrite(p)) {
        return { ...base, answer: undefined, skip: `${actor} does not have write access` };
      }
      return base;
    }
    default: {
      const head = p.pull_request?.head?.repo?.full_name;
      const base = p.repository?.full_name;
      return {
        prNumber: p.pull_request?.number ?? p.number,
        // Set so a push we caused ourselves is recognised and not reviewed
        // again, the same way a comment of ours is.
        actor: p.sender?.login,
        skip: head && base && head !== base ? 'the pull request comes from a fork' : undefined,
      };
    }
  }
}

function canWrite(p: EventPayload): boolean {
  return Boolean(p.repository?.permissions?.push || p.repository?.permissions?.admin);
}
