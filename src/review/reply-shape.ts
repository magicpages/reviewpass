/**
 * The shapes an endpoint returns when it accepts the findings schema without
 * enforcing it.
 *
 * Ollama Cloud does exactly that: measured against `deepseek-v4.1-flash:1017`
 * on a real pull request, 13 of 13 files came back as a bare finding object
 * instead of `{ findings: [...] }`, or with `line`/`lines` instead of
 * `start_line`/`end_line`, and `settled_by` as the quote string rather than
 * `{ path, line, quote }`. Its native `format` field behaves the same way. The
 * pipeline rejected every reply, so the review found nothing and the check
 * failed.
 *
 * The content is placeable; only the keys differ. These helpers translate the
 * keys, never the claims: a finding still needs numeric lines, a title and a
 * body. A reply with nothing usable stays a failed pass rather than becoming a
 * clean file, which is the false all-clear this reviewer exists to prevent.
 */

type Obj = Record<string, unknown>;

export interface FindingsReply {
  findings: unknown[];
  /** Whether the reply used a wrapper or key the schema does not allow. */
  repaired: boolean;
}

const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A line number, tolerating the quoted digits a model may emit for an integer. */
const lineNumber = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
};

/** `lines: "10-12"` or `lines: ["10", "12"]`, the two forms seen in replies. */
function rangeOf(f: Obj): { start: number; end: number } | undefined {
  const lines = f.lines;
  if (typeof lines === 'string') {
    const m = /^\s*(\d+)\s*(?:[-–—]\s*(\d+))?\s*$/.exec(lines);
    if (m) return { start: Number(m[1]), end: Number(m[2] ?? m[1]) };
  }
  if (Array.isArray(lines)) {
    // `lineNumber`, not `Number`: `Number(null)` and `Number('')` are both 0,
    // which would place a finding at line 0 instead of rejecting the entry.
    const nums = lines.map(lineNumber).filter((n): n is number => n !== undefined);
    if (nums.length) return { start: nums[0]!, end: nums[nums.length - 1]! };
  }
  return undefined;
}

/**
 * The findings a reply carries, with the schema's key names, or `null` when it
 * carries none.
 *
 * Accepts the three shapes a model that ignored the wrapper produces: the
 * object the schema asks for, the bare array, and a single finding object. The
 * second flag says the reply had to be translated, so the caller can report the
 * endpoint problem instead of repairing it silently.
 */
export function findingsOf(value: unknown, path: string): FindingsReply | null {
  if (Array.isArray(value)) return read(value, path, true);
  if (!isObject(value)) return null;
  if (Array.isArray(value.findings)) return read(value.findings, path, false);
  if (isFindingLike(value)) return read([value], path, true);
  return null;
}

/** Whether an object is a finding rather than a wrapper, a summary or an error. */
function isFindingLike(value: Obj): boolean {
  return typeof value.title === 'string'
    || typeof value.body === 'string'
    || typeof value.start_line === 'number'
    || typeof value.line === 'number'
    || typeof value.lines === 'string';
}

/** Read every entry, keeping whether any of them needed a key translated. */
function read(findings: unknown[], path: string, wrapped: boolean): FindingsReply {
  let repaired = wrapped;
  const out = findings.map((f) => {
    const one = normalizeFinding(f, path);
    if (one.repaired) repaired = true;
    return one.value;
  });
  return { findings: out, repaired };
}

/**
 * One finding (or sibling site) with the line and citation keys the pipeline
 * reads.
 *
 * `path` is the file under review; a reply that names its own file wins, which
 * is what the whole-change pass needs.
 */
function normalizeFinding(value: unknown, path: string): { value: unknown; repaired: boolean } {
  if (!isObject(value)) return { value, repaired: false };
  const f: Obj = { ...value };
  let repaired = false;

  if (typeof f.path !== 'string' && typeof f.file === 'string') {
    f.path = f.file;
    repaired = true;
  }

  const range = rangeOf(f);
  const start = lineNumber(f.start_line) ?? lineNumber(f.line_start) ?? lineNumber(f.line) ?? range?.start;
  const end = lineNumber(f.end_line) ?? lineNumber(f.line_end) ?? lineNumber(f.line) ?? range?.end ?? start;
  if (start !== undefined) {
    if (f.start_line !== start) repaired = true;
    f.start_line = start;
  }
  if (end !== undefined) {
    if (f.end_line !== end) repaired = true;
    f.end_line = end;
  }

  const evidencePath = typeof f.path === 'string' ? f.path : path;
  const quote = typeof f.settled_by === 'string'
    ? f.settled_by
    : typeof f.evidence === 'string' ? f.evidence : undefined;
  if (quote?.trim() && !isObject(f.settled_by)) {
    f.settled_by = { path: evidencePath, line: start ?? 1, quote: quote.trim() };
    repaired = true;
  } else if (isObject(f.settled_by)) {
    const citation: Obj = { ...f.settled_by };
    if (typeof citation.path !== 'string') {
      citation.path = evidencePath;
      repaired = true;
    }
    const line = lineNumber(citation.line);
    if (line === undefined) {
      citation.line = start ?? 1;
      repaired = true;
    } else if (citation.line !== line) {
      citation.line = line;
      repaired = true;
    }
    f.settled_by = citation;
  }

  if (Array.isArray(f.siblings)) {
    f.siblings = f.siblings.map((s) => {
      const one = normalizeFinding(s, evidencePath);
      if (one.repaired) repaired = true;
      return one.value;
    });
  }
  return { value: f, repaired };
}
