// Guards the user: pacing group events resolve to their catalog spec, and unlisted kinds return null.
import { describe, expect, it } from 'vitest';
import { eventSpec } from '../../../src/shared/activity/event-catalog.js';

describe('eventSpec', () => {
  it('answers for a pacing group of any name, and for no unlisted kind', () => {
    expect(eventSpec('fake.rate_limited')).toMatchObject({ severity: 'warning', summary: true, child: false });
    expect(eventSpec('fake.cooldown_ended')).toMatchObject({ severity: 'info' });
    expect(eventSpec('rate_limited')).toBeNull();
    expect(eventSpec('document.archived')).toBeNull();
    expect(eventSpec('toString')).toBeNull();
  });
});
