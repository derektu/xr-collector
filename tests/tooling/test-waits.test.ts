// Guards the developer, not the user: a test that waits with its own bound fails on a busy machine although
// the product works.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { filesUnder } from '../support/source-files.js';

const sources = [...filesUnder('tests'), ...filesUnder('.claude/skills/verify/tests')]
  .filter((file) => /\.tsx?$/u.test(file) && file !== 'tests/support/wait.ts' && !file.startsWith('tests/tooling/fixtures/'));
const using = (pattern: RegExp) => sources.filter((file) => pattern.test(readFileSync(file, 'utf8'))).sort();

function ownsTimeLimit(file: string): boolean {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/u);
  return lines.some((line, index) => {
    if (/^\s*(it|test|describe)\b.*\{\s*timeout:/u.test(line)) return true;
    const closing = /^(\s*)\}, *\d[\d_]*\);/u.exec(line);
    if (!closing) return false;
    const indent = closing[1]!;
    for (let at = index - 1; at >= 0; at -= 1) {
      const opening = lines[at]!;
      if (!opening.startsWith(indent) || /^\s/u.test(opening.slice(indent.length)) || opening.trim() === '') continue;
      return /^(it|test|describe)\b/u.test(opening.slice(indent.length));
    }
    return false;
  });
}

describe('waits in tests', () => {
  it('waits for a state only through the shared helper', () => {
    expect(sources).toContain('tests/domain/jobs/job-manager.test.ts');
    expect(sources).toContain('.claude/skills/verify/tests/flows.test.ts');
    expect(using(/vi\.waitFor\(|vi\.waitUntil\(|expect\.poll\(/u)).toEqual([]);
  });

  it('starts no child process that sleeps, as a busy machine wakes it later than the product waits; the test ends it or writes to its stdin instead', () => {
    expect(using(/Start-Sleep\s/u)).toEqual([]);
  });

  it('gives no test a time limit of its own', () => {
    expect(sources.filter(ownsTimeLimit)).toEqual([]);
  });
});
