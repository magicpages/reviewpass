/**
 * A suggestion block is committed verbatim, so only replacement source belongs
 * in one. On reviewpass#35 two findings on `test/whole-change.test.ts` carried an
 * instruction to the author and a prose-wrapped snippet as their suggestions;
 * "Commit suggestion" would have written English over a line of the test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applicableSuggestion } from '../src/review/run.js';
import { renderFinding } from '../src/github/client.js';
import type { Finding } from '../src/types.js';

// The two suggestions exactly as they were posted.
const instruction = "Add a test case where the model returns a bare finding without a `file` field and assert that "
  + "`findInChange` rejects with an error like 'had no file'.";
const wrapped = [
  'Change the assertion to:',
  '```',
  'assert.deepEqual(out.map((f) => [f.path, f.startLine, f.endLine, f.settledBy?.quote]), [',
  "  ['src/deploy.ts', 10, 10, 'changed src/deploy.ts'],",
  ']);',
  '```',
].join('\n');

test('an instruction or a prose-wrapped snippet is not offered as a committable suggestion', () => {
  assert.equal(applicableSuggestion(instruction, 'test/whole-change.test.ts'), undefined);
  assert.equal(applicableSuggestion(wrapped, 'test/whole-change.test.ts'), undefined);
});

test('replacement source is kept, including lines that read like English', () => {
  const kept = [
    "  assert.equal(out.length, 1, 'one finding survives');",
    '    Return the id of the user who owns the record.',   // an indented docstring line
    '// Retry once before giving up on the endpoint.',
    'Description: Reviews pull requests with a local model',
    'SELECT id FROM users WHERE deleted_at IS NULL',
  ];
  for (const s of kept) assert.equal(applicableSuggestion(s, 'src/a.ts'), s, s);
});

test('in a prose file a sentence or a fence is the replacement', () => {
  assert.equal(applicableSuggestion(instruction, 'docs/running-it.md'), instruction);
  assert.equal(applicableSuggestion(wrapped, 'README.md'), wrapped);
  assert.equal(applicableSuggestion(instruction, 'LICENSE'), instruction);
});

test('a suggestion holding a fence is posted inside a longer one', () => {
  const f: Finding = {
    path: 'README.md', startLine: 3, endLine: 5, severity: 'minor', category: 'maintainability',
    title: 'Show the install command', body: 'The section names a command it never shows.',
    suggestion: '```sh\nnpm ci\n```\n',
  };
  const out = renderFinding(f);
  assert.ok(out.includes('\n````suggestion\n```sh\nnpm ci\n```\n````\n'), out);
});

test('an ordinary suggestion keeps the three-backtick fence', () => {
  const f: Finding = {
    path: 'src/a.ts', startLine: 3, endLine: 3, severity: 'minor', category: 'correctness',
    title: 'Await the write', body: 'The promise is dropped.', suggestion: 'await write(x);',
  };
  assert.ok(renderFinding(f).includes('\n```suggestion\nawait write(x);\n```\n'));
});
