import * as github from '@actions/github';
import { apiBaseUrl } from './auth.js';
import { readIntent, type IntentSource } from '../platform/intent.js';
import type { ChangedFile, Finding, PullRequestContext } from '../types.js';
import { narrowToPullRequest } from './diff-scope.js';
import { addedLineNumbers } from '../context/select.js';
import {
  FINDING_RE, FINDING_RE_ALL, SHA_MARKER_RE, OUR_MARKER_RE, WALKTHROUGH_MARKER,
  isWalkthroughComment, linkedIssueNumbers, planInlineComments, renderFinding,
  type ExistingReview, type Rebuttal, type ReviewPlan,
} from '../platform/common.js';

import type { Platform } from '../platform/index.js';
import { deriveMemory, type DerivedMemory, type MemoryOptions } from '../store/derive.js';

type Octokit = ReturnType<typeof github.getOctokit>;

export class GitHubClient implements Platform {
  readonly kind = 'github';

  /** GraphQL can resolve a review thread, so the responder can close the ones it settles. */
  readonly canResolveThreads = true;

  private kit: Octokit;

  /** The login we post as, when known, so we can recognise our own comments. */
  readonly selfLogin?: string;

  /** Where a configurable intent command looks for a ticket key. */
  private lastTitle = '';
  private lastBranch = '';

  constructor(
    token: string,
    private owner: string,
    private repo: string,
    selfLogin?: string,
    /** Mints a fresh token, when the caller knows how. See `renewAuth`. */
    private renew?: () => Promise<string>,
  ) {
    // `baseUrl` rather than the default, so this runs against GitHub Enterprise
    // Server. Nothing read `GITHUB_API_URL` before, which made the tool unusable
    // for exactly the audience that self-hosts on purpose.
    this.kit = github.getOctokit(token, { baseUrl: apiBaseUrl() });
    this.selfLogin = selfLogin;
  }

  /**
   * Swap in a freshly minted token.
   *
   * A GitHub App installation token lasts an hour, and it is minted once when
   * the run starts. A review on one card routinely outlives that: on
   * customer-portal#3451 the model work took seventy-eight minutes, and the
   * review — twenty-one candidates, sixteen of them grounded — was thrown away
   * at the final step with `Bad credentials`. The cost of that failure is the
   * whole run, and it lands on the largest pull requests, which are the ones
   * most worth reviewing.
   *
   * Called before posting rather than on a timer: that is where the token is
   * needed and where losing it is unrecoverable. Best-effort — if renewing
   * fails, the existing token is still worth trying.
   */
  async renewAuth(): Promise<boolean> {
    if (!this.renew) return false;
    try {
      this.kit = github.getOctokit(await this.renew(), { baseUrl: apiBaseUrl() });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param atSha Review the PR as it stood at this commit instead of at its head.
   *   Used to replay a historical review against known outcomes.
   */
  /** Every commit on the pull request, oldest first. */
  async pullRequestCommits(number: number): Promise<string[]> {
    const commits = await this.kit.paginate(this.kit.rest.pulls.listCommits, {
      owner: this.owner, repo: this.repo, pull_number: number, per_page: 100,
    });
    return commits.map((c) => c.sha);
  }

  async loadPullRequest(number: number, incremental: boolean, atSha?: string): Promise<PullRequestContext> {
    const { data: pr } = await this.kit.rest.pulls.get({
      owner: this.owner, repo: this.repo, pull_number: number,
    });

    const files = await this.kit.paginate(this.kit.rest.pulls.listFiles, {
      owner: this.owner, repo: this.repo, pull_number: number, per_page: 100,
    });

    const prior = await this.loadExistingReview(number);
    const useIncremental = !atSha && incremental
      && Boolean(prior.lastReviewedSha) && prior.lastReviewedSha !== pr.head.sha;

    // On an incremental run, review only what changed since reviewpass last
    // looked — but only among files this pull request actually touches.
    //
    // The range from the last reviewed commit to the head is not the same set.
    // When a branch takes an update from its base, every file merged in between
    // appears in it, and those belong to other people's pull requests. One run
    // reviewed fifty files this way where the pull request changed seven: the
    // findings landed on code the author had never seen, GitHub refused every
    // anchor because the paths were not in the diff, and the extra forty-three
    // files' worth of calls hit the rate limit.
    //
    // `files` is the pull request's own file list from the API, which is the
    // authority on what belongs here. The incremental range only narrows it.
    const changed: ChangedFile[] = atSha
      ? await this.compareFiles(pr.base.sha, atSha)
      : useIncremental
        ? narrowToPullRequest(
            await this.compareFiles(prior.lastReviewedSha!, pr.head.sha),
            files.map((f) => this.toChangedFile(f)),
          )
        : files.map((f) => this.toChangedFile(f));
    const head = atSha ?? pr.head.sha;

    const issues = linkedIssueNumbers(`${pr.title}\n${pr.body ?? ''}`);
    this.lastTitle = pr.title;
    this.lastBranch = pr.head.ref;

    return {
      owner: this.owner,
      repo: this.repo,
      number,
      title: pr.title,
      body: pr.body ?? '',
      author: pr.user?.login ?? 'unknown',
      baseSha: pr.base.sha,
      headSha: head,
      baseRef: pr.base.ref,
      files: changed,
      reviewedFrom: useIncremental ? prior.lastReviewedSha! : pr.base.sha,
      reviewedTo: head,
      isIncremental: useIncremental,
      linkedIssues: issues,
      closed: pr.state === 'closed',
      merged: Boolean(pr.merged_at),
      intent: await this.readIntent(issues),
    };
  }

  private readIntent(issues: number[]): Promise<IntentSource[]> {
    return readIntent(issues, async (number) => {
      const { data } = await this.kit.rest.issues.get({
        owner: this.owner, repo: this.repo, issue_number: number,
      });
      return { title: data.title, body: data.body ?? '', isPullRequest: Boolean(data.pull_request) };
    }, this.lastTitle, this.lastBranch);
  }

  private toChangedFile(f: {
    filename: string; previous_filename?: string; status: string;
    additions: number; deletions: number; patch?: string;
  }): ChangedFile {
    return {
      path: f.filename,
      previousPath: f.previous_filename,
      status: f.status as ChangedFile['status'],
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch,
      addedLines: f.patch ? addedLineNumbers(f.patch) : [],
    };
  }

  private async compareFiles(base: string, head: string): Promise<ChangedFile[]> {
    const { data } = await this.kit.rest.repos.compareCommitsWithBasehead({
      owner: this.owner, repo: this.repo, basehead: `${base}...${head}`,
    });
    return (data.files ?? []).map((f) => this.toChangedFile(f));
  }

  /**
   * Whether the pull request is still worth reviewing.
   *
   * A review takes tens of minutes on one card, and a pull request can be
   * merged a minute into it. Everything after that point is spent on code that
   * is already in the base branch, and the findings land where nobody is
   * looking — while whatever is behind it in the queue waits.
   *
   * Answers true when it cannot tell. Losing a finished review to a failed
   * status call is the worse mistake of the two.
   */
  async isStillOpen(number: number): Promise<boolean> {
    try {
      const { data } = await this.kit.rest.pulls.get({
        owner: this.owner, repo: this.repo, pull_number: number,
      });
      return data.state === 'open';
    } catch {
      return true;
    }
  }

  /** What reviewpass has already said on this PR — the basis for not repeating itself. */
  async loadExistingReview(number: number): Promise<ExistingReview> {
    const fingerprints = new Set<string>();
    let lastReviewedSha: string | undefined;
    let walkthroughCommentId: number | undefined;

    const comments = await this.kit.paginate(this.kit.rest.pulls.listReviewComments, {
      owner: this.owner, repo: this.repo, pull_number: number, per_page: 100,
    });
    for (const c of comments) {
      const m = FINDING_RE.exec(c.body ?? '');
      if (m) fingerprints.add(m[1]!);
    }
    // Findings listed in a review's body - smaller points, and those outside the
    // diff - carry markers too. Without reading them, the next round raises each
    // one again as new.
    const reviews = await this.kit.paginate(this.kit.rest.pulls.listReviews, {
      owner: this.owner, repo: this.repo, pull_number: number, per_page: 100,
    });
    for (const r of reviews) {
      for (const m of (r.body ?? '').matchAll(FINDING_RE_ALL)) {
        const fp = m[1];
        if (fp) fingerprints.add(fp);
      }
    }

    const issueComments = await this.kit.paginate(this.kit.rest.issues.listComments, {
      owner: this.owner, repo: this.repo, issue_number: number, per_page: 100,
    });
    for (const c of issueComments) {
      if (!c.body || !isWalkthroughComment(c.body)) continue;
      walkthroughCommentId = c.id;
      lastReviewedSha = SHA_MARKER_RE.exec(c.body)?.[1];
    }

    return {
      fingerprints, lastReviewedSha, walkthroughCommentId,
      openFindings: await this.countOpenFindings(number),
    };
  }

  /**
   * Work out which findings can be posted inline. GitHub rejects an entire
   * review if any single comment points outside the diff, so this split has to
   * happen before the summary is written — the summary reports the leftovers.
   */
  planComments(findings: Finding[], diffLines: Map<string, Set<number>>): ReviewPlan {
    return planInlineComments(findings, diffLines, (f) => renderFinding(f));
  }


  /**
   * The head SHA as it stands right now.
   *
   * A review takes minutes, and people push during them. When the head moves
   * before the review is submitted, GitHub anchors the comments to a commit
   * that is no longer current: those whose lines still map get re-anchored,
   * and the rest are marked outdated and collapsed out of the Files view. The
   * finding most worth reading disappears silently - which is exactly what
   * happened on one review here, with the head moving 19 seconds before it
   * posted.
   */
  async currentHeadSha(number: number): Promise<string | null> {
    try {
      const { data } = await this.kit.rest.pulls.get({
        owner: this.owner, repo: this.repo, pull_number: number,
      });
      return data.head.sha;
    } catch {
      return null;
    }
  }

  /**
   * Clear a blocking review this reviewer left earlier and no longer stands by.
   *
   * A REQUEST_CHANGES verdict is not a comment, it is a lock: once submitted it
   * blocks the pull request until the same reviewer dismisses or supersedes it.
   * Nothing here did that, so the first time the reviewer blocked a merge it
   * would have blocked it permanently - the author fixes everything, the next
   * run finds nothing, and the stale verdict still sits on the pull request.
   *
   * Being able to *block* and being able to *stop blocking* are one feature, so
   * this runs on every review whose verdict is not itself REQUEST_CHANGES.
   */
  async dismissStaleReviews(number: number, reason: string): Promise<number> {
    let dismissed = 0;
    try {
      const { data } = await this.kit.rest.pulls.listReviews({
        owner: this.owner, repo: this.repo, pull_number: number, per_page: 100,
      });
      for (const r of data) {
        if (r.state !== 'CHANGES_REQUESTED') continue;
        // Only our own. Identifying by marker as well as by login is what keeps
        // this working on the default token, where we have no login to compare
        // against because `github-actions[bot]` is not knowable up front.
        const mine = this.selfLogin
          ? r.user?.login === this.selfLogin
          : OUR_MARKER_RE.test(r.body ?? '');
        if (!mine) continue;
        await this.kit.rest.pulls.dismissReview({
          owner: this.owner, repo: this.repo, pull_number: number,
          review_id: r.id, message: reason, event: 'DISMISS',
        });
        dismissed++;
      }
    } catch (err) {
      // Dismissal failing must not lose the review that was just produced. The
      // cost is a stale block a human can clear; the cost of throwing here is
      // the whole run.
      console.error(`  Could not dismiss an earlier review: ${String(err).slice(0, 160)}`);
    }
    return dismissed;
  }

  async submitReview(
    number: number,
    headSha: string,
    plan: ReviewPlan,
    summary: string,
    event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
  ): Promise<{ posted: number; degraded: boolean }> {
    // GitHub refuses APPROVE and REQUEST_CHANGES on your own pull request, and
    // refuses the whole submission - so a self-authored PR got no review at all,
    // not even a degraded one, because the retry reused the rejected event.
    // Two things can fail independently here: the verdict and the anchors.
    // Matched loosely on purpose. A first attempt required the verb to follow
    // "can not" with no gap, so GitHub's actual wording - "Can not request
    // changes on your own pull request" - never matched and the review degraded
    // to a summary with every inline comment dropped. The phrase that matters
    // is "own pull request"; nothing else GitHub rejects says that.
    const isOwnPrRejection = (m: string) => /own pull request/i.test(m);

    /**
     * GitHub throttles content creation separately from the API rate limit, and
     * a review carrying ninety-two inline comments trips it. The block is
     * temporary and the response says how long to wait, so waiting is the whole
     * fix — failing here would throw away a review that already cost half an
     * hour of model time.
     */
    const isSecondaryLimit = (err: unknown) =>
      /secondary rate limit/i.test(err instanceof Error ? err.message : String(err));

    const retryAfter = (err: unknown): number => {
      const headers = (err as { response?: { headers?: Record<string, string> } })?.response?.headers;
      const s = Number(headers?.['retry-after']);
      return Number.isFinite(s) && s > 0 ? Math.min(s, 120) * 1000 : 30_000;
    };

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    /** Post, waiting out a content-creation block rather than losing the review. */
    const postWithBackoff = async (
      ev: typeof event, comments?: ReviewPlan['anchored'], body?: string,
    ) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await post(ev, comments, body);
        } catch (err) {
          if (!isSecondaryLimit(err) || attempt >= 3) throw err;
          const wait = retryAfter(err) * (attempt + 1);
          console.error(`  GitHub is throttling content creation; waiting ${Math.round(wait / 1000)}s`);
          await sleep(wait);
        }
      }
    };

    const post = (ev: typeof event, comments?: ReviewPlan['anchored'], body?: string) =>
      this.kit.rest.pulls.createReview({
        owner: this.owner, repo: this.repo, pull_number: number,
        commit_id: headSha, event: ev, body: body ?? summary,
        ...(comments ? { comments } : {}),
      });

    const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

    // GitHub throttles content creation, and a single review carrying ninety-two
    // inline comments is refused outright — the whole review is lost, not
    // trimmed. So the anchored comments are split: as many as GitHub will
    // reliably accept go on the lines they belong to, and the remainder are
    // listed in the review body. Nothing is dropped; a finding that does not fit
    // inline is still reported, just not attached to its line.
    const INLINE_LIMIT = 25;
    const inline = plan.anchored.slice(0, INLINE_LIMIT);
    const overflow = plan.anchored.slice(INLINE_LIMIT);
    const withOverflow = overflow.length
      ? `${summary}\n\n<details>\n<summary>${overflow.length} further findings</summary>\n\n` +
        overflow.map((c) => `**\`${c.path}\`:${c.line}**\n\n${c.body}`).join('\n\n---\n\n') +
        '\n\n</details>'
      : summary;

    try {
      await postWithBackoff(event, inline, withOverflow);
      return { posted: inline.length, degraded: overflow.length > 0 };
    } catch (err) {
      const first = message(err);

      // The verdict was the problem, not the anchors: keep the inline comments
      // and drop to a plain comment review.
      if (isOwnPrRejection(first) && event !== 'COMMENT') {
        try {
          await postWithBackoff('COMMENT', plan.anchored);
          return { posted: plan.anchored.length, degraded: false };
        } catch { /* fall through to summary-only */ }
      }

      // One bad anchor fails the whole review, so fall back to a summary-only
      // submission that still carries every finding.
      const listed = plan.anchored.length
        ? `\n\n<details>\n<summary>Findings (${plan.anchored.length})</summary>\n\n` +
          plan.anchored.map((c) => `**\`${c.path}\`:${c.line}**\n\n${c.body}`).join('\n\n---\n\n') +
          '\n\n</details>'
        : '';
      const body = `${summary}\n\n> Inline comments could not be attached (${first.slice(0, 200)}).${listed}`;
      const fallbackEvent = isOwnPrRejection(first) ? 'COMMENT' : event;
      await postWithBackoff(fallbackEvent, undefined, body);
      return { posted: 0, degraded: true };
    }
  }

  /**
   * The id of our own top-level comment, when one exists.
   *
   * So a caller that did not load the prior review — an error handler, say —
   * can still replace the note it left rather than posting a second one.
   */
  async findWalkthroughId(number: number): Promise<number | undefined> {
    try {
      // Every page, as `loadExistingReview` already does. A single page is the
      // oldest hundred comments, so on a busy pull request a note posted after
      // them is invisible to the lookup — and the upsert below would then create
      // the duplicate this exists to prevent.
      const comments = await this.kit.paginate(this.kit.rest.issues.listComments, {
        owner: this.owner, repo: this.repo, issue_number: number, per_page: 100,
      });
      return comments.find((c) => isWalkthroughComment(c.body ?? ''))?.id;
    } catch {
      return undefined;
    }
  }

  /**
   * The head commit of a pull request, without loading the whole thing.
   *
   * A check run has to be attached to a commit, and a review started from a
   * comment has none to hand: `issue_comment` carries no `pull_request` object.
   */
  async headShaOf(number: number): Promise<string | undefined> {
    try {
      const { data } = await this.kit.rest.pulls.get({
        owner: this.owner, repo: this.repo, pull_number: number,
      });
      return data.head.sha;
    } catch {
      return undefined;
    }
  }

  /**
   * Announce the review as a check run on the head commit.
   *
   * A review triggered by a comment runs a workflow whose head is the default
   * branch, so it never joins the pull request's check suite. The page reads
   * "all checks have passed" while the review is still running, and the only
   * sign of life is a note edited in place — which GitHub stamps with the time
   * it was first written, so an hours-old timestamp sits above work that
   * started a minute ago. A check run is the one surface that shows it.
   *
   * Best-effort: the App needs `checks: write`, and a review that cannot
   * announce itself is still a review worth finishing.
   */
  async startCheck(headSha: string, detailsUrl?: string): Promise<number | undefined> {
    try {
      const { data } = await this.kit.rest.checks.create({
        owner: this.owner,
        repo: this.repo,
        name: 'reviewpass',
        head_sha: headSha,
        status: 'in_progress',
        started_at: new Date().toISOString(),
        ...(detailsUrl ? { details_url: detailsUrl } : {}),
        output: {
          title: 'Reviewing',
          summary: 'Every finding is checked against the code before it is posted, '
            + 'so this takes a few minutes.',
        },
      });
      return data.id;
    } catch {
      return undefined;
    }
  }

  async finishCheck(
    id: number,
    conclusion: 'success' | 'neutral' | 'failure',
    title: string,
    summary: string,
  ): Promise<void> {
    try {
      await this.kit.rest.checks.update({
        owner: this.owner,
        repo: this.repo,
        check_run_id: id,
        status: 'completed',
        conclusion,
        completed_at: new Date().toISOString(),
        output: { title, summary },
      });
    } catch { /* the review is posted; failing to close the check must not undo it */ }
  }

  /**
   * Write the walkthrough comment, and say which one it wrote.
   *
   * A run posts the progress note first and the review second. Returning the id
   * lets the caller hand it to the second call, so the common path never
   * depends on reading back a comment written moments earlier — the listing is
   * not guaranteed to show it yet, and a miss creates the duplicate this exists
   * to prevent. The lookup stays as the fallback for a run that inherited a
   * comment it did not write.
   */
  async upsertWalkthrough(
    number: number, body: string, existingId?: number,
  ): Promise<number | undefined> {
    const id = existingId ?? await this.findWalkthroughId(number);
    if (id) {
      await this.kit.rest.issues.updateComment({
        owner: this.owner, repo: this.repo, comment_id: id, body,
      });
      return id;
    }
    const { data } = await this.kit.rest.issues.createComment({
      owner: this.owner, repo: this.repo, issue_number: number, body,
    });
    return data?.id;
  }

  /** Resolve reviewpass's own threads whose finding no longer reproduces. */
  /**
   * Threads where a maintainer answered a finding and nothing answered back.
   *
   * A reply is the highest-value signal this tool receives: somebody read the
   * finding, checked it against code they know, and wrote down why it was
   * wrong. Until now that was only ever *read* - mined later for learnings -
   * and never *answered*, so a pull request accumulated open threads arguing
   * with a reviewer that had already moved on. Twenty-five findings drew
   * eleven such rebuttals on one pull request, every one of them correct.
   *
   * Only our own threads, and only where the last word is not ours: a thread we
   * already answered is a conversation, not an open question.
   */
  async openRebuttals(number: number): Promise<Rebuttal[]> {
    const query = `query($owner:String!,$repo:String!,$number:Int!){
      repository(owner:$owner,name:$repo){ pullRequest(number:$number){
        reviewThreads(first:100){ nodes {
          id isResolved path line
          comments(first:20){ nodes { databaseId author{login} body } }
        } } } } }`;
    const data = await this.kit.graphql<{
      repository: { pullRequest: { reviewThreads: { nodes: {
        id: string; isResolved: boolean; path: string; line: number | null;
        comments: { nodes: { databaseId: number; author: { login: string } | null; body: string }[] };
      }[] } } };
    }>(query, { owner: this.owner, repo: this.repo, number });

    const out: Rebuttal[] = [];
    for (const t of data.repository.pullRequest.reviewThreads.nodes) {
      if (t.isResolved) continue;
      const comments = t.comments.nodes;
      const root = comments[0];
      const fingerprint = root && FINDING_RE.exec(root.body)?.[1];
      if (!root || !fingerprint) continue;

      // "Ours" is the marker, not the author. The identity that posts these
      // changes - these threads were opened under a human account before the
      // App existed - and a thread does not stop being ours because the
      // credential did.
      const isOurs = (c: { author: { login: string } | null; body: string }) =>
        c.body.includes(WALKTHROUGH_MARKER) || FINDING_RE.test(c.body) ||
        (this.selfLogin ? c.author?.login === this.selfLogin : false);

      const replies = comments.slice(1).filter((c) => c.body.trim());
      if (!replies.length) continue;
      // If we spoke last, the ball is not in our court.
      if (isOurs(replies[replies.length - 1]!)) continue;

      out.push({
        threadId: t.id,
        rootCommentId: root.databaseId,
        fingerprint,
        path: t.path,
        line: t.line,
        finding: root.body.replace(/<!--[\s\S]*?-->/g, '').trim(),
        replies: replies.map((c) => ({ id: c.databaseId, author: c.author?.login ?? 'unknown', body: c.body.trim() })),
      });
    }
    return out;
  }

  /** How many of our own finding threads are still unresolved. */
  async countOpenFindings(number: number): Promise<number> {
    try {
      const data = await this.kit.graphql<{
        repository: { pullRequest: { reviewThreads: { nodes: {
          isResolved: boolean; comments: { nodes: { body: string }[] };
        }[] } } };
      }>(
        `query($owner:String!,$repo:String!,$number:Int!){
           repository(owner:$owner,name:$repo){ pullRequest(number:$number){
             reviewThreads(first:100){ nodes {
               isResolved comments(first:1){ nodes { body } }
             } } } } }`,
        { owner: this.owner, repo: this.repo, number },
      );
      return data.repository.pullRequest.reviewThreads.nodes.filter(
        (t) => !t.isResolved && FINDING_RE.test(t.comments.nodes[0]?.body ?? ''),
      ).length;
    } catch {
      // Unknown is not zero, but a review must not fail because a count did.
      // Callers treat 0 as "nothing outstanding", which only loses the guard.
      return 0;
    }
  }

  /** Answer inside a thread rather than starting a new one. */
  async replyInThread(number: number, thread: Rebuttal, body: string): Promise<void> {
    await this.kit.rest.pulls.createReplyForReviewComment({
      owner: this.owner, repo: this.repo, pull_number: number,
      comment_id: thread.rootCommentId, body,
    });
  }

  /**
   * Post a comment: in the thread when `inReplyToId` names a review comment,
   * on the conversation otherwise.
   */
  async postComment(number: number, body: string, inReplyToId?: number): Promise<void> {
    if (inReplyToId) {
      await this.kit.rest.pulls.createReplyForReviewComment({
        owner: this.owner, repo: this.repo, pull_number: number,
        comment_id: inReplyToId, body,
      });
      return;
    }
    await this.kit.rest.issues.createComment({
      owner: this.owner, repo: this.repo, issue_number: number, body,
    });
  }

  /** What reviewers said in recent pull requests. See `deriveMemory`. */
  recallMemory(opts: MemoryOptions): Promise<DerivedMemory> {
    return deriveMemory(this.kit, this.owner, this.repo, opts);
  }

  /** Mark one thread resolved, by its GraphQL node id. */
  async resolveThreadById(threadId: string): Promise<void> {
    await this.kit.graphql(
      `mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread { id } } }`,
      { id: threadId },
    );
  }

  async resolveThreads(number: number, fingerprints: Set<string>): Promise<number> {
    if (!fingerprints.size) return 0;
    const query = `query($owner:String!,$repo:String!,$number:Int!){
      repository(owner:$owner,name:$repo){ pullRequest(number:$number){
        reviewThreads(first:100){ nodes { id isResolved comments(first:1){ nodes { body } } } } } } }`;
    const data = await this.kit.graphql<{
      repository: { pullRequest: { reviewThreads: { nodes: {
        id: string; isResolved: boolean; comments: { nodes: { body: string }[] } }[] } } };
    }>(query, { owner: this.owner, repo: this.repo, number });

    let resolved = 0;
    for (const t of data.repository.pullRequest.reviewThreads.nodes) {
      if (t.isResolved) continue;
      const fp = FINDING_RE.exec(t.comments.nodes[0]?.body ?? '')?.[1];
      if (!fp || !fingerprints.has(fp)) continue;
      await this.kit.graphql(
        `mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread { id } } }`,
        { id: t.id },
      );
      resolved++;
    }
    return resolved;
  }
}
