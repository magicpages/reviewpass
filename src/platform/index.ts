import type { Finding, PullRequestContext } from '../types.js';
import type { DerivedMemory, MemoryOptions } from '../store/derive.js';
import type { ExistingReview, Rebuttal, ReviewPlan } from './common.js';

export type PlatformKind = 'github' | 'forgejo';

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * Everything the pipeline asks of the code host.
 *
 * One implementation per host, chosen once at start-up. The pipeline, the
 * responder and the entry point talk to this and never to a host's API, so what
 * a host cannot do is decided inside its implementation and not at the call
 * sites.
 *
 * Methods that exist only because a host lacks something (`canResolveThreads`,
 * the `startCheck` that becomes a commit status) say so on the implementation.
 */
export interface Platform {
  readonly kind: PlatformKind;

  /** The login we post as, when known, so we can recognise our own comments. */
  readonly selfLogin?: string;

  /**
   * Whether a review thread can be marked resolved through the API.
   *
   * When it cannot, the responder answers every outcome with a reply instead,
   * so a thread it has judged is not judged again on the next event.
   */
  readonly canResolveThreads: boolean;

  loadPullRequest(number: number, incremental: boolean, atSha?: string): Promise<PullRequestContext>;
  pullRequestCommits(number: number): Promise<string[]>;
  isStillOpen(number: number): Promise<boolean>;
  currentHeadSha(number: number): Promise<string | null>;
  headShaOf(number: number): Promise<string | undefined>;

  /** What reviewpass has already said on this pull request. */
  loadExistingReview(number: number): Promise<ExistingReview>;

  /** Split findings into those that can sit on a changed line and those that cannot. */
  planComments(findings: Finding[], diffLines: Map<string, Set<number>>): ReviewPlan;

  submitReview(
    number: number,
    headSha: string,
    plan: ReviewPlan,
    summary: string,
    event: ReviewEvent,
  ): Promise<{ posted: number; degraded: boolean }>;

  /** Withdraw our earlier blocking reviews. Returns how many were withdrawn. */
  dismissStaleReviews(number: number, reason: string): Promise<number>;

  findWalkthroughId(number: number): Promise<number | undefined>;
  upsertWalkthrough(number: number, body: string, existingId?: number): Promise<number | undefined>;

  /** A visible "reviewing" status on the head commit. The handle goes back to `finishCheck`. */
  startCheck(headSha: string, detailsUrl?: string): Promise<number | undefined>;
  finishCheck(
    id: number,
    conclusion: 'success' | 'neutral' | 'failure',
    title: string,
    summary: string,
  ): Promise<void>;

  /** Our threads where a person answered last. */
  openRebuttals(number: number): Promise<Rebuttal[]>;
  /** Answer a thread as close to inside it as the host allows. */
  replyInThread(number: number, thread: Rebuttal, body: string): Promise<void>;
  resolveThreadById(threadId: string): Promise<void>;
  /** Resolve our threads whose finding no longer reproduces. Returns how many. */
  resolveThreads(number: number, fingerprints: Set<string>): Promise<number>;

  /**
   * Post a comment. `inReplyToId` is the review comment being answered, when
   * the comment came from one; hosts that cannot reply in a thread post on the
   * conversation instead.
   */
  postComment(number: number, body: string, inReplyToId?: number): Promise<void>;

  /** Corrections maintainers made on earlier pull requests. */
  recallMemory(opts: MemoryOptions): Promise<DerivedMemory>;

  /** Replace credentials that may have expired. False when there is nothing to renew. */
  renewAuth(): Promise<boolean>;
}
