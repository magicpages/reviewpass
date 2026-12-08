import type { ReviewEvent } from '../platform/index.js';

/**
 * The pure half of the Forgejo client: how its payloads map onto what the
 * pipeline expects. No I/O, so each rule can be asserted directly.
 */

export interface FjReview {
  id: number;
  user?: { login: string } | null;
  state: string;
  body?: string;
  comments_count?: number;
  dismissed?: boolean;
}

export interface FjComment {
  id: number;
  body?: string;
  path: string;
  /** New-file line the comment sits on; 0 once the code has moved on. */
  position?: number;
  original_position?: number;
  pull_request_review_id: number;
  resolver?: { login: string } | null;
  user?: { login: string } | null;
  html_url?: string;
}

/** One conversation: the comments of a review that share a file and a line. */
export interface FjThread {
  reviewId: number;
  path: string;
  line: number | null;
  resolved: boolean;
  /** Oldest first; the first is the root. */
  comments: FjComment[];
}

export function groupThreads(comments: FjComment[]): FjThread[] {
  const byKey = new Map<string, FjThread>();
  for (const c of [...comments].sort((a, b) => a.id - b.id)) {
    const line = c.position || c.original_position || null;
    const key = `${c.pull_request_review_id}|${c.path}|${line}`;
    const thread = byKey.get(key) ?? { reviewId: c.pull_request_review_id, path: c.path, line, resolved: false, comments: [] };
    thread.comments.push(c);
    // Resolving marks the root comment; any marked comment closes the conversation.
    if (c.resolver) thread.resolved = true;
    byKey.set(key, thread);
  }
  return [...byKey.values()];
}

/**
 * GitHub's verbs are not Forgejo's, and the difference is silent: `APPROVE` is
 * accepted and stored as a pending review that nobody can see. Forgejo wants
 * `APPROVED`.
 */
export function forgejoReviewEvent(event: ReviewEvent): 'APPROVED' | 'REQUEST_CHANGES' | 'COMMENT' {
  return event === 'APPROVE' ? 'APPROVED' : event;
}

/** What a finished check becomes as a commit status. */
export function forgejoStatusState(conclusion: 'success' | 'neutral' | 'failure'): 'success' | 'warning' | 'failure' {
  return conclusion === 'neutral' ? 'warning' : conclusion;
}

/** Written on a reply posted outside its thread, so the next run knows it was answered. */
export const replyMarker = (rootCommentId: number, answeredCommentId: number) =>
  `<!-- reviewpass:reply:${rootCommentId}:${answeredCommentId} -->`;
export const REPLY_MARKER_RE = /<!-- reviewpass:reply:(\d+):(\d+) -->/g;

/**
 * The patch of each file, keyed by its new path, cut from one unified diff.
 *
 * Forgejo's file list has no patches. The patch is what starts at the first
 * `@@`, which is the form GitHub returns and the rest of the tool expects.
 * A file with no hunks (binary, mode change, pure rename) gets no entry.
 */
export function diffByPath(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const chunk of diff.split(/^diff --git /m).slice(1)) {
    const lines = chunk.split('\n');
    const firstHunk = lines.findIndex((l) => l.startsWith('@@'));
    if (firstHunk < 0) continue;
    const path = pathOf(lines.slice(0, firstHunk));
    if (!path) continue;
    out.set(path, lines.slice(firstHunk).join('\n').replace(/\n+$/, ''));
  }
  return out;
}

/** The new path of a file from its diff header lines. */
function pathOf(header: string[]): string | undefined {
  const plus = header.find((l) => l.startsWith('+++ '));
  const minus = header.find((l) => l.startsWith('--- '));
  // The whole path, not a substring of it: `dev/null.ts` is a file somebody can
  // add, and `includes('/dev/null')` reads its header as a deletion and looks
  // for the path in the `---` line, which names nothing the review can use.
  const named = plus && pathFromHeader(plus) !== '/dev/null' ? plus : minus;
  return named ? stripPrefix(pathFromHeader(named)) : undefined;
}

/** The path a `+++`/`---` header names, without its timestamp. */
function pathFromHeader(line: string): string {
  return unquote(line.slice(4).replace(/\t.*$/, ''));
}

function stripPrefix(p: string): string | undefined {
  return /^[ab]\//.test(p) ? p.slice(2) : undefined;
}

/** Git quotes paths holding unusual bytes: `"caf\303\251.ts"`. */
function unquote(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p;
  const bytes: number[] = [];
  const inner = p.slice(1, -1);
  const escapes: Record<string, number> = { t: 9, n: 10, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== '\\') { bytes.push(...Buffer.from(ch)); continue; }
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1, i + 4));
    if (octal) { bytes.push(parseInt(octal[0], 8)); i += 3; continue; }
    const next = inner[i + 1];
    if (next !== undefined && next in escapes) { bytes.push(escapes[next]!); i++; continue; }
    bytes.push(92);
  }
  return Buffer.from(bytes).toString('utf8');
}
