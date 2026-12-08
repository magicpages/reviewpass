import type { ChangedFile, Finding, PullRequestContext } from '../types.js';
import { addedLineNumbers } from '../context/select.js';
import { memoryFromThreads, type DerivedMemory, type MemoryOptions, type MemoryThread } from '../store/derive.js';
import type { Platform, ReviewEvent } from '../platform/index.js';
import {
  FINDING_RE, FINDING_RE_ALL, OUR_MARKER_RE, SHA_MARKER_RE, WALKTHROUGH_MARKER,
  isWalkthroughComment, linkedIssueNumbers, planInlineComments, renderFinding,
  type ExistingReview, type Rebuttal, type ReviewPlan,
} from '../platform/common.js';
import { readIntent, type IntentSource } from '../platform/intent.js';
import { diffByPath, forgejoReviewEvent, forgejoStatusState, groupThreads, REPLY_MARKER_RE, replyMarker } from './map.js';
import type { FjComment, FjReview, FjThread } from './map.js';

/** Where the REST API lives, as the Forgejo runner announces it. */
export function forgejoApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  const api = env.GITHUB_API_URL;
  if (api && /\/api\/v1\/?$/.test(api)) return api.replace(/\/$/, '');
  const server = env.GITHUB_SERVER_URL;
  if (!server) throw new Error('Cannot find the Forgejo server: neither GITHUB_API_URL nor GITHUB_SERVER_URL is set.');
  return `${server.replace(/\/$/, '')}/api/v1`;
}

export class ForgejoError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface FjPull {
  number: number;
  title: string;
  body: string;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  user?: { login: string } | null;
  merge_base?: string;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
}

interface FjFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
}

type Fetch = typeof fetch;

export interface ForgejoOptions {
  token: string;
  /** `https://host/api/v1` */
  apiUrl: string;
  owner: string;
  repo: string;
  selfLogin?: string;
  /** Replaceable so the request shapes can be asserted without a server. */
  fetch?: Fetch;
}

const PAGE = 50;
const INLINE_LIMIT = 25;

/**
 * Forgejo over its own REST API.
 *
 * Forgejo shares the shape of GitHub's pull request model but not its API, and
 * four things GitHub offers are missing. Each is handled where it arises and
 * listed in docs/forgejo.md:
 *
 *  - no check runs: a commit status stands in (`startCheck`/`finishCheck`);
 *  - no thread replies or thread resolution over the API: answers go on the
 *    conversation, linked to the thread (`replyInThread`), and nothing resolves;
 *  - no per-file patches in the file list: the patch is cut out of the diff;
 *  - no GraphQL: every thread read is REST, review by review.
 */
export class ForgejoClient implements Platform {
  readonly kind = 'forgejo';
  readonly canResolveThreads = false;
  readonly selfLogin?: string;

  private token: string;
  private readonly apiUrl: string;
  private readonly owner: string;
  private readonly repo: string;
  private readonly fetchImpl: Fetch;
  private lastTitle = '';
  private lastBranch = '';
  private statuses = new Map<number, { sha: string; url?: string }>();
  private nextStatusId = 1;

  constructor(opts: ForgejoOptions) {
    this.token = opts.token;
    this.apiUrl = opts.apiUrl.replace(/\/$/, '');
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.selfLogin = opts.selfLogin;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** A bot user's token does not expire. */
  async renewAuth(): Promise<boolean> {
    return false;
  }

  // -- transport ------------------------------------------------------------

  private repoPath(path: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${path}`;
  }

  private async send(method: string, path: string, body?: unknown, accept = 'application/json'): Promise<Response> {
    const res = await this.fetchImpl(`${this.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `token ${this.token}`,
        accept,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Forgejo answers `{"message": "...", "url": "..."}`; the message is the useful part.
      let detail = text;
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && 'message' in parsed && typeof parsed.message === 'string') {
          detail = parsed.message;
        }
      } catch { /* not JSON */ }
      throw new ForgejoError(res.status, `${method} ${path} -> ${res.status} ${detail.slice(0, 300)}`);
    }
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.send(method, path, body)).json() as Promise<T>;
  }

  /** Every page of a list. Forgejo caps page size server-side, so the total decides when to stop. */
  private async list<T>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 200; page++) {
      const qs = new URLSearchParams({ ...query, page: String(page), limit: String(PAGE) });
      const res = await this.send('GET', `${path}?${qs}`);
      const items = (await res.json()) as T[];
      if (!items.length) break;
      out.push(...items);
      const total = Number(res.headers.get('x-total-count'));
      if (Number.isFinite(total) && total > 0 ? out.length >= total : items.length < PAGE) break;
    }
    return out;
  }

  // -- pull request ---------------------------------------------------------

  async pullRequestCommits(number: number): Promise<string[]> {
    const commits = await this.list<{ sha: string }>(
      this.repoPath(`/pulls/${number}/commits`), { verification: 'false', files: 'false' },
    );
    return commits.map((c) => c.sha);
  }

  async loadPullRequest(number: number, incremental: boolean, atSha?: string): Promise<PullRequestContext> {
    // Replaying a review at an old commit needs a per-commit diff, which this API
    // does not serve. Only the benchmark does it.
    if (atSha) throw new Error('Reviewing a pull request at a past commit is not supported on Forgejo.');

    const pr = await this.json<FjPull>('GET', this.repoPath(`/pulls/${number}`));
    const files = await this.list<FjFile>(this.repoPath(`/pulls/${number}/files`));
    // The file list carries no patches. The whole diff does, so cut it per file.
    const patches = diffByPath(await (await this.send('GET', this.repoPath(`/pulls/${number}.diff`), undefined, 'text/plain')).text());
    const all = files.map((f) => toChangedFile(f, patches.get(f.filename)));

    const prior = await this.loadExistingReview(number);
    let changed = all;
    let useIncremental = incremental && Boolean(prior.lastReviewedSha) && prior.lastReviewedSha !== pr.head.sha;
    if (useIncremental) {
      // The comparison names the files; the patches stay the pull request's own,
      // because it does not return any. A file touched since the last review is
      // therefore shown in full rather than as the new hunks only, and the
      // fingerprints keep it from repeating what was already said.
      try {
        const cmp = await this.json<{ files?: { filename: string }[] }>(
          'GET', this.repoPath(`/compare/${prior.lastReviewedSha}...${pr.head.sha}`),
        );
        const names = new Set((cmp.files ?? []).map((f) => f.filename));
        changed = all.filter((f) => names.has(f.path));
      } catch {
        // The last reviewed commit is gone after a force push. Reviewing everything
        // is the safe answer; failing the run is not.
        useIncremental = false;
      }
    }

    const issues = linkedIssueNumbers(`${pr.title}\n${pr.body ?? ''}`);
    this.lastTitle = pr.title;
    this.lastBranch = pr.head.ref;
    const base = pr.merge_base || pr.base.sha;

    return {
      owner: this.owner,
      repo: this.repo,
      number,
      title: pr.title,
      body: pr.body ?? '',
      author: pr.user?.login ?? 'unknown',
      baseSha: base,
      headSha: pr.head.sha,
      baseRef: pr.base.ref,
      files: changed,
      reviewedFrom: useIncremental ? prior.lastReviewedSha! : base,
      reviewedTo: pr.head.sha,
      isIncremental: useIncremental,
      linkedIssues: issues,
      closed: pr.state === 'closed',
      merged: Boolean(pr.merged || pr.merged_at),
      intent: await this.intent(issues),
    };
  }

  private intent(issues: number[]): Promise<IntentSource[]> {
    return readIntent(issues, async (number) => {
      const issue = await this.json<{ title: string; body?: string; pull_request?: unknown }>(
        'GET', this.repoPath(`/issues/${number}`),
      );
      return { title: issue.title, body: issue.body ?? '', isPullRequest: Boolean(issue.pull_request) };
    }, this.lastTitle, this.lastBranch);
  }

  /** Answers true when it cannot tell: losing a finished review to a failed lookup is the worse mistake. */
  async isStillOpen(number: number): Promise<boolean> {
    try {
      const pr = await this.json<FjPull>('GET', this.repoPath(`/pulls/${number}`));
      return pr.state !== 'closed' && !pr.merged;
    } catch {
      return true;
    }
  }

  async currentHeadSha(number: number): Promise<string | null> {
    return (await this.headShaOf(number)) ?? null;
  }

  async headShaOf(number: number): Promise<string | undefined> {
    try {
      return (await this.json<FjPull>('GET', this.repoPath(`/pulls/${number}`))).head.sha;
    } catch {
      return undefined;
    }
  }

  // -- what we have already said -------------------------------------------

  /**
   * Review comments, grouped into conversations.
   *
   * Forgejo has no list of every review comment on a pull request. A review's
   * comments are read one review at a time, and a conversation is the comments
   * of one review that share a file and a line: a person replying from the web
   * page joins the review the thread started in.
   */
  private async loadThreads(number: number, reviews?: FjReview[]): Promise<FjThread[]> {
    const all = reviews ?? await this.list<FjReview>(this.repoPath(`/pulls/${number}/reviews`));
    const comments: FjComment[] = [];
    for (const r of all) {
      if (!r.comments_count) continue;
      comments.push(...await this.json<FjComment[]>(
        'GET', this.repoPath(`/pulls/${number}/reviews/${r.id}/comments`),
      ));
    }
    return groupThreads(comments);
  }

  async loadExistingReview(number: number): Promise<ExistingReview> {
    const fingerprints = new Set<string>();
    let lastReviewedSha: string | undefined;
    let walkthroughCommentId: number | undefined;

    const reviews = await this.list<FjReview>(this.repoPath(`/pulls/${number}/reviews`));
    const threads = await this.loadThreads(number, reviews);
    for (const t of threads) {
      for (const c of t.comments) {
        const m = FINDING_RE.exec(c.body ?? '');
        if (m) fingerprints.add(m[1]!);
      }
    }
    // Findings listed in a review's body carry markers too. Without reading
    // them, the next round raises each one again as new.
    for (const r of reviews) {
      for (const m of (r.body ?? '').matchAll(FINDING_RE_ALL)) {
        if (m[1]) fingerprints.add(m[1]);
      }
    }

    const issueComments = await this.list<{ id: number; body?: string }>(this.repoPath(`/issues/${number}/comments`));
    for (const c of issueComments) {
      if (!c.body || !isWalkthroughComment(c.body)) continue;
      walkthroughCommentId = c.id;
      lastReviewedSha = SHA_MARKER_RE.exec(c.body)?.[1];
    }

    return {
      fingerprints, lastReviewedSha, walkthroughCommentId,
      openFindings: threads.filter((t) => !t.resolved && FINDING_RE.test(t.comments[0]?.body ?? '')).length,
    };
  }

  /**
   * Forgejo takes a comment on any line without complaint and detaches it from
   * the diff, so unlike GitHub nothing rejects a bad anchor. This split is the
   * only guard. A comment covers one line: a finding on a range sits on its last
   * line and says where it starts.
   */
  planComments(findings: Finding[], diffLines: Map<string, Set<number>>): ReviewPlan {
    return planInlineComments(findings, diffLines, (f, start) =>
      renderFinding(f, start ? { from: start, to: f.endLine } : undefined));
  }

  // -- reviews --------------------------------------------------------------

  /**
   * Withdraw a blocking review of ours.
   *
   * Forgejo lets only a repository admin dismiss a review, so a bot with write
   * access gets a 403 here. A later approval supersedes an earlier verdict by
   * itself, which covers the common case; a "comment" verdict after a block is
   * what stays standing until an admin clears it.
   */
  async dismissStaleReviews(number: number, reason: string): Promise<number> {
    let dismissed = 0;
    try {
      const reviews = await this.list<FjReview>(this.repoPath(`/pulls/${number}/reviews`));
      for (const r of reviews) {
        if (r.state !== 'REQUEST_CHANGES' || r.dismissed) continue;
        const mine = this.selfLogin ? r.user?.login === this.selfLogin : OUR_MARKER_RE.test(r.body ?? '');
        if (!mine) continue;
        await this.send('POST', this.repoPath(`/pulls/${number}/reviews/${r.id}/dismissals`), { message: reason });
        dismissed++;
      }
    } catch (err) {
      console.error(`  Could not dismiss an earlier review: ${String(err).slice(0, 160)}`
        + (err instanceof ForgejoError && err.status === 403 ? ' (dismissing needs admin access to the repository)' : ''));
    }
    return dismissed;
  }

  async submitReview(
    number: number,
    headSha: string,
    plan: ReviewPlan,
    summary: string,
    event: ReviewEvent,
  ): Promise<{ posted: number; degraded: boolean }> {
    // Forgejo refuses a verdict on your own pull request ("approve your own pull
    // is not allowed") and refuses the whole submission. Same recovery as on
    // GitHub: keep the inline comments and drop to a plain comment review.
    const isOwnPrRejection = (m: string) => /own pull/i.test(m);

    const post = (ev: ReviewEvent, comments: ReviewPlan['anchored'] | undefined, body: string) =>
      this.send('POST', this.repoPath(`/pulls/${number}/reviews`), {
        commit_id: headSha,
        event: forgejoReviewEvent(ev),
        body,
        ...(comments?.length ? { comments: comments.map((c) => ({ path: c.path, body: c.body, new_position: c.line })) } : {}),
      });

    const inline = plan.anchored.slice(0, INLINE_LIMIT);
    const overflow = plan.anchored.slice(INLINE_LIMIT);
    const listing = (cs: ReviewPlan['anchored']) =>
      cs.map((c) => `**\`${c.path}\`:${c.line}**\n\n${c.body}`).join('\n\n---\n\n');
    const withOverflow = overflow.length
      ? `${summary}\n\n<details>\n<summary>${overflow.length} further findings</summary>\n\n${listing(overflow)}\n\n</details>`
      : summary;

    try {
      await post(event, inline, withOverflow);
      return { posted: inline.length, degraded: overflow.length > 0 };
    } catch (err) {
      const first = err instanceof Error ? err.message : String(err);

      if (isOwnPrRejection(first) && event !== 'COMMENT') {
        try {
          await post('COMMENT', plan.anchored, summary);
          return { posted: plan.anchored.length, degraded: false };
        } catch { /* fall through to summary-only */ }
      }

      const listed = plan.anchored.length
        ? `\n\n<details>\n<summary>Findings (${plan.anchored.length})</summary>\n\n${listing(plan.anchored)}\n\n</details>`
        : '';
      const body = `${summary}\n\n> Inline comments could not be attached (${first.slice(0, 200)}).${listed}`;
      await post(isOwnPrRejection(first) ? 'COMMENT' : event, undefined, body);
      return { posted: 0, degraded: true };
    }
  }

  // -- walkthrough ----------------------------------------------------------

  async findWalkthroughId(number: number): Promise<number | undefined> {
    try {
      const comments = await this.list<{ id: number; body?: string }>(this.repoPath(`/issues/${number}/comments`));
      return comments.find((c) => isWalkthroughComment(c.body ?? ''))?.id;
    } catch {
      return undefined;
    }
  }

  async upsertWalkthrough(number: number, body: string, existingId?: number): Promise<number | undefined> {
    const id = existingId ?? await this.findWalkthroughId(number);
    if (id) {
      await this.send('PATCH', this.repoPath(`/issues/comments/${id}`), { body });
      return id;
    }
    return (await this.json<{ id: number }>('POST', this.repoPath(`/issues/${number}/comments`), { body })).id;
  }

  async postComment(number: number, body: string): Promise<void> {
    // A thread cannot be answered over the API, so even a reply to a review
    // comment goes to the conversation.
    await this.send('POST', this.repoPath(`/issues/${number}/comments`), { body });
  }

  // -- status ---------------------------------------------------------------

  /**
   * A commit status in place of a check run, which Forgejo does not have. The
   * handle is local: a status is addressed by commit and context, so `finishCheck`
   * only needs to remember which commit this one went to.
   */
  async startCheck(headSha: string, detailsUrl?: string): Promise<number | undefined> {
    try {
      await this.setStatus(headSha, 'pending', 'Reviewing', detailsUrl);
      const id = this.nextStatusId++;
      this.statuses.set(id, { sha: headSha, url: detailsUrl });
      return id;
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
    const started = this.statuses.get(id);
    if (!started) return;
    try {
      await this.setStatus(started.sha, forgejoStatusState(conclusion), `${title}: ${summary}`.replace(/\s+/g, ' '), started.url);
    } catch { /* the review is posted; failing to close the status must not undo it */ }
  }

  private async setStatus(sha: string, state: string, description: string, targetUrl?: string): Promise<void> {
    await this.send('POST', this.repoPath(`/statuses/${encodeURIComponent(sha)}`), {
      context: 'reviewpass',
      state,
      description: description.slice(0, 250),
      ...(targetUrl ? { target_url: targetUrl } : {}),
    });
  }

  // -- threads --------------------------------------------------------------

  /** Threads where a person answered a finding of ours and nothing answered back. */
  async openRebuttals(number: number): Promise<Rebuttal[]> {
    const threads = await this.loadThreads(number);
    // Our answers live on the conversation, not in the thread, so the thread
    // alone never shows that it was answered. The marker on each answer does.
    const answered = new Map<number, number>();
    for (const c of await this.list<{ body?: string }>(this.repoPath(`/issues/${number}/comments`))) {
      for (const m of (c.body ?? '').matchAll(REPLY_MARKER_RE)) {
        const root = Number(m[1]);
        answered.set(root, Math.max(answered.get(root) ?? 0, Number(m[2])));
      }
    }

    const isOurs = (c: FjComment) => this.isOurs(c);

    const out: Rebuttal[] = [];
    for (const t of threads) {
      if (t.resolved) continue;
      const root = t.comments[0];
      const fingerprint = root && FINDING_RE.exec(root.body ?? '')?.[1];
      if (!root || !fingerprint) continue;

      const replies = t.comments.slice(1).filter((c) => (c.body ?? '').trim());
      const last = replies[replies.length - 1];
      if (!last || isOurs(last)) continue;
      if ((answered.get(root.id) ?? 0) >= last.id) continue;

      out.push({
        threadId: String(root.id),
        rootCommentId: root.id,
        fingerprint,
        path: t.path,
        line: t.line,
        finding: (root.body ?? '').replace(/<!--[\s\S]*?-->/g, '').trim(),
        url: root.html_url,
        replies: replies.map((c) => ({ id: c.id, author: c.user?.login ?? 'unknown', body: (c.body ?? '').trim() })),
      });
    }
    return out;
  }

  async replyInThread(number: number, thread: Rebuttal, body: string): Promise<void> {
    const last = thread.replies[thread.replies.length - 1];
    const where = `\`${thread.path}${thread.line ? `:${thread.line}` : ''}\``;
    const head = `In reply to ${last ? `@${last.author} on ` : ''}${thread.url ? `[${where}](${thread.url})` : where}:`;
    await this.postComment(number, `${replyMarker(thread.rootCommentId, last?.id ?? thread.rootCommentId)}\n${head}\n\n${body}`);
  }

  /** Forgejo has no API for it. The thread stays open until a person closes it. */
  async resolveThreadById(): Promise<void> {}

  /**
   * How many of these findings are no longer open, which on Forgejo is not the
   * same as how many threads were closed.
   *
   *
   * There is no resolve call, so a thread stays open in the UI until a person
   * closes it, and the count the pipeline keeps would only ever climb: every
   * finding we raised once, and somebody fixed, would be reported as still open
   * and would keep a clean review from approving. A finding this review does not
   * raise again is settled for that purpose whatever the thread looks like, so
   * it counts here and nothing is posted.
   */
  async resolveThreads(number: number, fingerprints: Set<string> = new Set()): Promise<number> {
    if (!fingerprints.size) return 0;
    const threads = await this.loadThreads(number);
    return threads.filter((t) => {
      if (t.resolved) return false;
      const fp = FINDING_RE.exec(t.comments[0]?.body ?? '')?.[1];
      return fp !== undefined && fingerprints.has(fp);
    }).length;
  }

  // -- memory ---------------------------------------------------------------

  async recallMemory(opts: MemoryOptions): Promise<DerivedMemory> {
    const limit = opts.pullRequests ?? 50;
    try {
      const pulls = await this.json<{ number: number }[]>(
        'GET', `${this.repoPath('/pulls')}?${new URLSearchParams({ state: 'all', sort: 'recentupdate', limit: String(Math.min(limit, PAGE)) })}`,
      );
      const threads: MemoryThread[] = [];
      for (const pr of pulls) {
        for (const t of await this.loadThreads(pr.number)) {
          // Only what other people wrote. A finding of ours sits in the thread as
          // its first comment and reads, to the derivation, exactly like a reply
          // that argues with us: without the author, every finding we ever posted
          // would come back as a correction and be suppressed on sight.
          const others = t.comments.filter((c) => !this.isOurs(c)).map((c) => ({ body: c.body ?? '' }));
          if (others.length) threads.push({ number: pr.number, path: t.path, comments: others });
        }
      }
      return memoryFromThreads(threads, limit, opts.log);
    } catch (err) {
      opts.log?.(`could not recall earlier reviews (${String(err).slice(0, 100)})`);
      return { rejected: new Set(), learnings: [] };
    }
  }

  /**
   * Whether a comment came from us.
   *
   * The login when the token's owner is known, since that is the account the
   * comment was posted as. The markers cover the case where it is not: every
   * walkthrough and every finding carries one, and a comment of ours without
   * either is a reply in the conversation.
   */
  private isOurs(c: FjComment): boolean {
    if (this.selfLogin) return c.user?.login === this.selfLogin;
    return (c.body ?? '').includes(WALKTHROUGH_MARKER) || FINDING_RE.test(c.body ?? '');
  }

  /** The login behind the token. */
  async whoami(): Promise<string | undefined> {
    try {
      return (await this.json<{ login: string }>('GET', '/user')).login;
    } catch {
      return undefined;
    }
  }
}

function toChangedFile(f: FjFile, patch: string | undefined): ChangedFile {
  return {
    path: f.filename,
    previousPath: f.previous_filename || undefined,
    status: mapStatus(f.status),
    additions: f.additions,
    deletions: f.deletions,
    patch,
    addedLines: patch ? addedLineNumbers(patch) : [],
  };
}

/** Forgejo says `changed` and `deleted` where GitHub says `modified` and `removed`. */
function mapStatus(s: string): ChangedFile['status'] {
  if (s === 'changed') return 'modified';
  if (s === 'deleted') return 'removed';
  return s as ChangedFile['status'];
}
