// Broken, closed string unions drift across layers or SQLite readers accept missing nullable fields.
import { describe, expect, it } from 'vitest';
import { EVENT_SEVERITIES, isEventSeverity } from '../../../src/shared/activity/event-catalog.js';
import { CHANGE_KINDS, isChangeKind } from '../../../src/shared/api/changes.js';
import { isThemePreference, THEME_PREFERENCES } from '../../../src/shared/api/theme-preference.js';
import { CONTENT_EXTENTS, isContentExtent, parseDocumentMetadata, parseVersionRow } from '../../../src/shared/documents/document-metadata.js';
import { assertNever, isOneOf } from '../../../src/shared/lib/guards.js';

describe('shared guards and closed value parsers', () => {
  it('accepts only listed string literals in isOneOf and throws on unexpected values in assertNever', () => {
    const allowed = ['alpha', 'beta'] as const;
    expect(isOneOf('alpha', allowed)).toBe(true);
    expect(isOneOf('gamma', allowed)).toBe(false);
    expect(isOneOf(null, allowed)).toBe(false);
    expect(isOneOf(42, allowed)).toBe(false);
    expect(() => assertNever('bogus' as never)).toThrow('Unexpected value: bogus');
  });

  it('guards ThemePreference, EventSeverity and ContentExtent from their single owners', () => {
    for (const theme of THEME_PREFERENCES) expect(isThemePreference(theme)).toBe(true);
    expect(isThemePreference('auto')).toBe(false);

    for (const severity of EVENT_SEVERITIES) expect(isEventSeverity(severity)).toBe(true);
    expect(isEventSeverity('fatal')).toBe(false);
    expect(isEventSeverity(null)).toBe(false);

    for (const extent of CONTENT_EXTENTS) expect(isContentExtent(extent)).toBe(true);
    expect(isContentExtent(null)).toBe(false);
    expect(isContentExtent('partial')).toBe(false);

    for (const kind of CHANGE_KINDS) expect(isChangeKind(kind)).toBe(true);
    expect(isChangeKind('bogus')).toBe(false);
    expect(isChangeKind(null)).toBe(false);
  });

  it('parses SQLite document version rows and rejects missing or non-string columns', () => {
    expect(parseVersionRow({ id: 'youtube:abc', hash: 'deadbeef' })).toEqual({ id: 'youtube:abc', hash: 'deadbeef' });
    expect(() => parseVersionRow({ id: 'youtube:abc' })).toThrow('Missing SQLite column "hash"');
    expect(() => parseVersionRow({ id: 123, hash: 'deadbeef' })).toThrow('Expected SQLite column "id" to be string');
  });

  it('requires explicit contentExtent (ContentExtent | null) when parsing serialized DocumentMetadata', () => {
    const base = {
      id: 'youtube:aaaaaaaaaa1',
      type: 'Transcript',
      sourceType: 'youtube',
      sourceId: 'aaaaaaaaaa1',
      sourceUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaa1',
      title: '標題',
      publisher: { id: 'UC-1', name: '頻道' },
      publishedAt: null,
      collectedAt: '2026-10-01T00:00:00.000Z',
      status: 'published',
      contentExtent: null,
      details: null,
    };
    expect(parseDocumentMetadata(JSON.stringify(base)).contentExtent).toBeNull();
    expect(parseDocumentMetadata(JSON.stringify({ ...base, contentExtent: 'summary' })).contentExtent).toBe('summary');
    const { contentExtent: _omitted, ...withoutContentExtent } = base;
    expect(() => parseDocumentMetadata(JSON.stringify(withoutContentExtent))).toThrow('invalid contentExtent');
    expect(() => parseDocumentMetadata(JSON.stringify({ ...base, contentExtent: 'unknown' }))).toThrow('invalid contentExtent');
  });
});
