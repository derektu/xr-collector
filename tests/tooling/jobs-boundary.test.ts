// Guards the developer, not the user: domain/jobs stays decoupled from source plugins and document collectors.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { filesUnder } from '../support/source-files.js';

function matchingLines(directory: string, pattern: RegExp): string[] {
  return filesUnder(directory).filter((file) => file.endsWith('.ts')).flatMap((file) => readFileSync(file, 'utf8').split('\n')
    .map((line, index) => pattern.test(line) ? `${file}:${index + 1}: ${line.trim()}` : null)
    .filter((line): line is string => line !== null));
}

describe('domain/jobs dependency boundary', () => {
  it('imports no DocumentCollector, SourcePlugin, UrlCollectingPlugin, SubscriptionPlugin, or captureItem', () => {
    expect(filesUnder('src/domain/jobs')).toContain('src/domain/jobs/job-runner.ts');
    expect(matchingLines('src/domain/jobs', /\b(?:DocumentCollector|SourcePlugin|UrlCollectingPlugin|SubscriptionPlugin|captureItem)\b/u)).toEqual([]);
  });
});
