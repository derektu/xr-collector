// Guards the developer, not the user: domain/vault stays decoupled from subscription records and source aggregation.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { filesUnder } from '../support/source-files.js';

function matchingLines(directory: string, pattern: RegExp): string[] {
  return filesUnder(directory).filter((file) => file.endsWith('.ts')).flatMap((file) => readFileSync(file, 'utf8').split('\n')
    .map((line, index) => pattern.test(line) ? `${file}:${index + 1}: ${line.trim()}` : null)
    .filter((line): line is string => line !== null));
}

describe('domain/vault dependency boundary', () => {
  it('imports no subscription-types and references no SubscriptionRecord anywhere under src/domain/vault', () => {
    expect(filesUnder('src/domain/vault')).toContain('src/domain/vault/documents/document-service.ts');
    const violations = matchingLines(
      'src/domain/vault',
      /shared\/subscriptions\/subscription-types|\bSubscriptionRecord\b/u,
    );
    expect(
      violations,
      'Keep cross-source subscription aggregation in src/domain/sources/ instead of importing SubscriptionRecord in src/domain/vault/ (see docs/architecture.md#執行與業務邊界)',
    ).toEqual([]);
  });

  it('imports from src/shared/subscriptions/ only through subscription-exchange.ts inside src/domain/vault/exchange/', () => {
    const violations = matchingLines('src/domain/vault', /shared\/subscriptions\//u)
      .filter((line) => !(/^src\/domain\/vault\/exchange\/[^:]+:\d+: .*shared\/subscriptions\/subscription-exchange\.js/u).test(line));
    expect(
      violations,
      'Only src/domain/vault/exchange/ may import the subscription-exchange contract from src/shared/subscriptions/ (see docs/architecture.md#執行與業務邊界)',
    ).toEqual([]);
  });
});
