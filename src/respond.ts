import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config/index.js';
import { ModelClient } from './model/client.js';
import type { Rebuttal } from './platform/common.js';
import type { PlatformKind } from './platform/index.js';
import { createPlatform } from './platform/select.js';
import { buildIndex } from './graph/index.js';
import { filesNamedIn } from './context/retrieve.js';
import {
  RESPONDER_SYSTEM, RESPONSE_SCHEMA, buildRespondPrompt, settleResponse,
} from './review/respond.js';

/**
 * Answer the maintainers who answered us.
 *
 * Deliberately not part of `runReview`. A push and a reply are different events
 * needing different work: one re-reads the code, the other re-reads an
 * argument. Folding them together meant a reply either triggered a whole
 * re-review - minutes of model time to produce nothing about the thing that was
 * actually said - or was mined silently for learnings and never answered.
 */

export interface RespondOptions {
  token: string;
  platform?: PlatformKind;
  selfLogin?: string;
  owner: string;
  repo: string;
  prNumber: number;
  workspace: string;
  /** The comment that triggered the run: answer only its thread. Omitted, every unanswered thread is answered. */
  triggerCommentId?: number;
  dryRun?: boolean;
  log?: (m: string) => void;
}

export interface RespondOutcome {
  answered: number;
  /** Confirmed fixed: thread resolved, nothing suppressed. */
  fixed: number;
  /** The finding was wrong: thread resolved and never raised again. */
  conceded: number;
  held: number;
  threads: { path: string; outcome: 'fixed' | 'concede' | 'hold'; reply: string }[];
}

/**
 * What each outcome does to the thread.
 *
 * A fix is resolved without a word. Replying "Confirmed" to every "fixed in
 * abc123" was half of what this pass posted on one pull request - chatter that
 * told the author nothing they had not just said. A concession resolves the
 * thread and is remembered, so the finding is not raised again; a hold keeps
 * it open and says why.
 */
export function actionFor(
  outcome: 'fixed' | 'concede' | 'hold',
  canResolve = true,
): { reply: boolean; resolve: boolean; remember: boolean } {
  return {
    reply: outcome !== 'fixed' || !canResolve,
    resolve: outcome !== 'hold' && canResolve,
    remember: outcome === 'concede',
  };
}

/**
 * Commit ids a reply names, e.g. "fixed in 0d73304". A run of hex inside a longer
 * token is not one: part of a UUID (`123e4567-e89b-...`) or a colour
 * (`#e5dcf9ff`) would otherwise read as a commit never pushed, and the thread
 * would be skipped for good.
 */
export function citedCommits(text: string): string[] {
  return [...new Set(text.match(/(?<![#\w-])[0-9a-f]{7,40}(?![\w-])/g) ?? [])]
    .filter((h) => /[a-f]/.test(h) && /\d/.test(h));
}

/**
 * The cited commits that are not on the pull request yet. Asked of the pull
 * request rather than the checkout, because CI checks out one commit deep: an
 * earlier fix commit is on the branch but not in the clone. Without the list
 * nothing is skipped - the thread is answered as it was before.
 */
export function unseenCommits(cited: string[], onPullRequest: string[] | undefined): string[] {
  if (!onPullRequest) return [];
  return cited.filter((c) => !onPullRequest.some((sha) => sha.startsWith(c)));
}

export async function runRespond(opts: RespondOptions): Promise<RespondOutcome> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const cfg = loadConfig(opts.workspace);
  const model = new ModelClient(cfg);
  const gh = createPlatform(opts.platform ?? 'github', {
    token: opts.token, owner: opts.owner, repo: opts.repo, selfLogin: opts.selfLogin,
  });

  let open = await gh.openRebuttals(opts.prNumber);
  if (opts.triggerCommentId) {
    const id = opts.triggerCommentId;
    open = open.filter((r) => r.rootCommentId === id || r.replies.some((c) => c.id === id));
  }
  if (!open.length) {
    log('No unanswered replies.');
    return { answered: 0, fixed: 0, conceded: 0, held: 0, threads: [] };
  }
  log(`${open.length} unanswered ${open.length === 1 ? 'reply' : 'replies'}`);

  const pr = await gh.loadPullRequest(opts.prNumber, false).catch(() => undefined);

  // The workspace has to be the code they are arguing about.
  //
  // Caught in testing, and it produced the most convincing possible wrong
  // answer: a worktree sat one commit behind, the reviewer read a stale-read
  // guard the maintainer had already replaced with an atomic one, and held its
  // ground citing a real line of a file that no longer looked like that. It
  // reasoned correctly from stale evidence, which is indistinguishable from
  // reasoning badly right up until someone checks. On the current head it
  // conceded immediately.
  //
  // Refusing to post is the point. A wrong concession is recorded as a
  // rejection and suppresses a real finding forever; a wrong hold argues with
  // somebody who is right, in public, under the team's own bot name.
  if (pr?.headSha) {
    let head: string | undefined;
    try {
      head = execFileSync('git', ['-C', opts.workspace, 'rev-parse', 'HEAD'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch { /* not a git checkout; nothing to compare */ }

    if (head && head !== pr.headSha) {
      const detail = `workspace is at ${head.slice(0, 8)}, pull request head is ${pr.headSha.slice(0, 8)}`;
      if (opts.dryRun) {
        log(`Warning: ${detail}. Answers will be judged against the wrong code.`);
      } else {
        throw new Error(
          `Refusing to reply: ${detail}. Check the workspace out at the pull request head first.`,
        );
      }
    }
  }
  // Built once for the whole run: the reply usually names the file that settles
  // the question, and resolving that name is what this pass turns on.
  const graph = await buildIndex(opts.workspace).catch(() => undefined);

  const out: RespondOutcome = { answered: 0, fixed: 0, conceded: 0, held: 0, threads: [] };

  const onPullRequest = await gh.pullRequestCommits(opts.prNumber).catch(() => undefined);
  for (const r of open) {
    // "Fixed in 0d73304" before 0d73304 is pushed: judged now, the reply meets the
    // old code and holds, correctly and uselessly - a public "it is still there"
    // to someone who has already fixed it. The thread stays open instead, until
    // the next reply in it or until someone resolves it.
    const unseen = unseenCommits(citedCommits(r.replies.map((c) => c.body).join('\n')), onPullRequest);
    if (unseen.length) {
      log(`  skipped  ${r.path}: the reply cites ${unseen.join(', ')}, which is not on the pull request yet`);
      continue;
    }
    try {
      const fileText = await readFile(join(opts.workspace, r.path), 'utf8').catch(() => undefined);
      const named = await filesNamedIn(
        { title: '', body: r.replies.map((c) => c.body).join('\n') },
        opts.workspace, r.path, graph,
      ).catch(() => []);

      const { value } = await model.json<{
        outcome?: string; reply: string; confidence?: number; contradicting_line?: string;
      }>(
        [
          { role: 'system', content: RESPONDER_SYSTEM },
          {
            role: 'user',
            content: buildRespondPrompt(r, fileText, named, pr && { title: pr.title, body: pr.body }),
          },
        ],
        RESPONSE_SCHEMA,
        { schemaName: 'response', model: cfg.model.verifyModel ?? cfg.model.name, maxTokens: 1536 },
      );

      const decision = settleResponse(value, fileText, log);
      log(`  ${decision.outcome.padEnd(7)}  ${r.path}: ${decision.reply.slice(0, 90)}`);
      out.threads.push({ path: r.path, outcome: decision.outcome, reply: decision.reply });
      if (decision.outcome === 'fixed') out.fixed++;
      else if (decision.outcome === 'concede') out.conceded++;
      else out.held++;
      out.answered++;

      if (opts.dryRun) continue;

      const action = actionFor(decision.outcome, gh.canResolveThreads);
      // "Fixed" is confirmed by resolving the thread. Where a thread cannot be
      // resolved, silence would leave it looking unanswered, so the confirmation is written.
      if (action.reply) await gh.replyInThread(opts.prNumber, r, decision.reply || 'Confirmed fixed.');

      // Both a fix and a concession close the thread; only one of them means
      // the finding was wrong.
      //
      // Recording a rejection suppresses that finding for good. Doing it when
      // somebody has just *fixed* what it reported would retire the finding
      // precisely because it worked — so "fixed in abc123" resolves the thread
      // and teaches nothing, while "this is wrong because…" resolves it and is
      // remembered.
      if (action.resolve) {
        await gh.resolveThreadById(r.threadId).catch((err) =>
          log(`  could not resolve the thread: ${String(err).slice(0, 120)}`));
      }
      if (action.remember) await recordRejection(opts, r);
    } catch (err) {
      // One thread failing must not cost the others. A reply that cannot be
      // written is a thread left open, which is where it started.
      log(`  could not answer ${r.path}: ${String(err).slice(0, 160)}`);
    }
  }

  log(`Answered ${out.answered}: ${out.fixed} fixed, ${out.conceded} conceded, ${out.held} held`);
  return out;
}

/**
 * Remember that this finding was argued down.
 *
 * Best-effort by design. The durable copy of this decision is the reply itself,
 * sitting in the thread, which `deriveMemory` reads back from GitHub on any
 * later run - so a store that is absent or read-only costs nothing that cannot
 * be reconstructed.
 */
async function recordRejection(opts: RespondOptions, r: Rebuttal): Promise<void> {
  try {
    const { openLearningStore } = await import('./pipeline.js');
    const cfg = loadConfig(opts.workspace);
    if (!cfg.learnings.enabled) return;
    const quiet = { info: () => {}, warn: () => {} };
    const store = await openLearningStore(cfg.learnings.dbPath, quiet);
    if (!store) return;
    store.reject(`${opts.owner}/${opts.repo}`, r.fingerprint);
    store.close();
  } catch {
    // No store, or no write access. The thread is the record.
  }
}
