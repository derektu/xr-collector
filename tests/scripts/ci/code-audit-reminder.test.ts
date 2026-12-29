// Guards the developer, not the user: broken, the weekly code-audit reminder opens issues with no
// src/ changes or misses the commit count and age thresholds.
import { describe, expect, it } from 'vitest';
import { evaluateAuditDue } from '../../../scripts/ci/code-audit-reminder.mjs';

describe('evaluateAuditDue', () => {
  it('requires at least one src/ commit and triggers on commit count or elapsed days', () => {
    expect(evaluateAuditDue({ srcCommits: 0, daysSinceLastAudit: 60 }))
      .toEqual({ due: false, reason: 'no_src_changes' });
    expect(evaluateAuditDue({ srcCommits: 15, daysSinceLastAudit: 3 }))
      .toEqual({ due: true, reason: 'commit_threshold' });
    expect(evaluateAuditDue({ srcCommits: 1, daysSinceLastAudit: 30 }))
      .toEqual({ due: true, reason: 'age_threshold' });
    expect(evaluateAuditDue({ srcCommits: 14, daysSinceLastAudit: 29 }))
      .toEqual({ due: false, reason: 'below_threshold' });
  });
});
