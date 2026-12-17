// Guards the developer, not the user: domain/jobs stays decoupled from source plugins, document collectors, and subscriptions.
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

  it('contains no subscription orchestration ports, reports, settings, or subscription-specific manager methods', () => {
    expect(filesUnder('src/domain/jobs')).toContain('src/domain/jobs/job-manager.ts');
    expect(matchingLines(
      'src/domain/jobs',
      /\b(?:SubscriptionPort|SubscriptionReports|forwardingPort|SubscriptionSettings|submitCheck|submitSubscriptionAdd|stopSubscription|subscriptionWork|checkJobs)\b/u,
    )).toEqual([]);
  });

  it('imports nothing from src/shared/subscriptions/', () => {
    const violations = matchingLines('src/domain/jobs', /shared\/subscriptions\//u);
    expect(
      violations,
      'Move job-owned shared types to src/shared/jobs/ instead of importing src/shared/subscriptions/ from src/domain/jobs/ (see docs/architecture.md#執行與業務邊界)',
    ).toEqual([]);
  });
});
