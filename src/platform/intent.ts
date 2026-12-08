import { execFileSync } from 'node:child_process';
import { envAny } from '../config/index.js';

export interface IntentSource {
  source: string;
  title: string;
  body: string;
}

/** An issue as far as intent is concerned. `undefined` when it cannot be read. */
export type IssueFetcher = (
  number: number,
) => Promise<{ title: string; body: string; isPullRequest: boolean } | undefined>;

/**
 * What the linked issues say, and whatever else the adopter can fetch.
 *
 * Issues first, because they cost nothing and need no configuration: a change
 * that says "closes #123" has already named where its requirements live, and
 * the reviewer otherwise judges the code only against itself.
 *
 * `REVIEWPASS_INTENT_COMMAND` covers the rest. Teams keep requirements in
 * trackers this tool has never heard of, and hardcoding any of them would be
 * both wrong and unhelpful to everyone else — so the adopter supplies a
 * command, it is run once per key found in the title and branch, and whatever
 * it prints is handed to the reviewer verbatim. Nothing here knows what a
 * ticket key looks like beyond a configurable pattern.
 */
export async function readIntent(
  issues: number[],
  fetchIssue: IssueFetcher,
  title: string,
  branch: string,
): Promise<IntentSource[]> {
  const out: IntentSource[] = [];

  for (const number of issues.slice(0, 3)) {
    try {
      const issue = await fetchIssue(number);
      // A pull request is an issue to this endpoint; its body is the PR
      // description the reviewer already has.
      if (!issue || issue.isPullRequest) continue;
      out.push({ source: `#${number}`, title: issue.title, body: issue.body });
    } catch {
      // Private, deleted, or in another repository. Intent is a bonus.
    }
  }

  const command = envAny('INTENT_COMMAND');
  if (command) {
    // The pattern is configurable because a ticket key is a convention, not a
    // standard: every team has its own prefix and its own shape.
    const pattern = new RegExp(envAny('INTENT_PATTERN') ?? '[A-Z][A-Z0-9]+-\\d+', 'g');
    const keys = [...new Set(`${title} ${branch}`.match(pattern) ?? [])].slice(0, 2);
    for (const key of keys) {
      try {
        const text = execFileSync('sh', ['-c', command], {
          encoding: 'utf8',
          env: { ...process.env, REVIEWPASS_TICKET: key },
          timeout: 30_000,
          maxBuffer: 1e7,
        }).trim();
        if (text) out.push({ source: key, title: key, body: text.slice(0, 8_000) });
      } catch {
        // A tracker that cannot be reached is not a reason to skip the review.
        // Anything else the command does - exits non-zero, is not installed -
        // costs the same: the ticket text is a bonus, and refusing to review
        // because a shell command failed would fail every review on a machine
        // that does not have the CLI.
      }
    }
  }
  return out;
}
