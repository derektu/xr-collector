// Broken, malformed YouTube document details crash the Reader or display wrong subtitle information.
import { describe, expect, it } from 'vitest';
import type { DocumentMetadata } from '../../../../src/shared/documents/document-types.js';
import { subtitleLine, youtubeDeclaration, youtubeDetails } from '../../../../src/domain/sources/youtube/shared.js';

function youtubeDocument(details: object | null): DocumentMetadata {
  return {
    id: 'youtube:dQw4w9WgXcQ',
    type: 'Transcript',
    sourceType: 'youtube',
    sourceId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: '影片',
    publisher: { id: 'UC-1', name: '頻道' },
    publishedAt: null,
    collectedAt: '2026-10-01T00:00:00.000Z',
    status: 'published',
    contentExtent: null,
    details,
  };
}

describe('youtubeDetails', () => {
  it.each([
    [
      'manual subtitle with language name',
      { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' },
      { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' },
    ],
    [
      'automatic subtitle with null language name',
      { languageCode: 'en', languageName: null, subtitleKind: 'automatic' },
      { languageCode: 'en', languageName: null, subtitleKind: 'automatic' },
    ],
    [
      'strips unknown extra fields',
      { languageCode: 'ja', languageName: '日本語', subtitleKind: 'manual', extra: true },
      { languageCode: 'ja', languageName: '日本語', subtitleKind: 'manual' },
    ],
  ])('parses valid YouTube details: %s', (_case, input, expected) => {
    expect(youtubeDetails(input)).toEqual(expected);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['string', 'zh-Hant'],
    ['number', 42],
    ['boolean', true],
    ['array', ['zh-Hant', null, 'manual']],
    ['empty object', {}],
    ['missing languageCode', { languageName: '中文', subtitleKind: 'manual' }],
    ['empty languageCode', { languageCode: '', languageName: '中文', subtitleKind: 'manual' }],
    ['non-string languageCode', { languageCode: 123, languageName: '中文', subtitleKind: 'manual' }],
    ['missing languageName', { languageCode: 'zh-Hant', subtitleKind: 'manual' }],
    ['non-string non-null languageName', { languageCode: 'zh-Hant', languageName: 123, subtitleKind: 'manual' }],
    ['missing subtitleKind', { languageCode: 'zh-Hant', languageName: null }],
    ['unknown subtitleKind', { languageCode: 'zh-Hant', languageName: null, subtitleKind: 'auto' }],
    ['null subtitleKind', { languageCode: 'zh-Hant', languageName: null, subtitleKind: null }],
    ['inherited prototype fields', Object.create({ languageCode: 'en', languageName: 'English', subtitleKind: 'manual' })],
  ])('returns null for invalid input: %s', (_case, input) => {
    expect(youtubeDetails(input)).toBeNull();
  });
});

describe('youtubeDeclaration.documentDetailLine', () => {
  it('formats manual and automatic subtitle lines and falls back to languageCode when languageName is null', () => {
    expect(subtitleLine({ languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' })).toBe('字幕：繁體中文・人工字幕');
    expect(subtitleLine({ languageCode: 'en', languageName: null, subtitleKind: 'automatic' })).toBe('字幕：en・自動字幕');
    expect(subtitleLine(null)).toBeNull();

    expect(youtubeDeclaration.documentDetailLine?.(youtubeDocument({
      languageCode: 'zh-TW', languageName: '中文（台灣）', subtitleKind: 'manual',
    }))).toBe('字幕：中文（台灣）・人工字幕');
    expect(youtubeDeclaration.documentDetailLine?.(youtubeDocument(null))).toBeNull();
    expect(youtubeDeclaration.documentDetailLine?.(youtubeDocument({ fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: 10 }))).toBeNull();
  });
});
