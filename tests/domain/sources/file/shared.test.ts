// Broken, malformed local file document details crash the Reader or display wrong file name and size.
import { describe, expect, it } from 'vitest';
import type { DocumentMetadata } from '../../../../src/shared/documents/document-types.js';
import { fileDeclaration, fileDetailLine, fileDetails } from '../../../../src/domain/sources/file/shared.js';

function fileDocument(details: object | null): DocumentMetadata {
  return {
    id: 'file:0123456789abcdef',
    type: 'File',
    sourceType: 'file',
    sourceId: '0123456789abcdef',
    sourceUrl: null,
    title: 'report',
    publisher: null,
    publishedAt: null,
    collectedAt: '2026-10-01T00:00:00.000Z',
    status: 'published',
    contentExtent: null,
    details,
  };
}

describe('fileDetails', () => {
  it.each([
    [
      'typical PDF metadata',
      { fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: 2048 },
      { fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: 2048 },
    ],
    [
      'zero-byte file metadata',
      { fileName: 'empty.txt', originalFormat: 'txt', sizeBytes: 0 },
      { fileName: 'empty.txt', originalFormat: 'txt', sizeBytes: 0 },
    ],
    [
      'strips unknown extra fields',
      { fileName: 'brief.md', originalFormat: 'md', sizeBytes: 128, extra: 'ignored' },
      { fileName: 'brief.md', originalFormat: 'md', sizeBytes: 128 },
    ],
  ])('parses valid file details: %s', (_case, input, expected) => {
    expect(fileDetails(input)).toEqual(expected);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['string', 'report.pdf'],
    ['number', 1024],
    ['boolean', false],
    ['array', ['report.pdf', 'pdf', 1024]],
    ['empty object', {}],
    ['missing fileName', { originalFormat: 'pdf', sizeBytes: 1024 }],
    ['empty fileName', { fileName: '', originalFormat: 'pdf', sizeBytes: 1024 }],
    ['non-string fileName', { fileName: 123, originalFormat: 'pdf', sizeBytes: 1024 }],
    ['missing originalFormat', { fileName: 'report.pdf', sizeBytes: 1024 }],
    ['empty originalFormat', { fileName: 'report.pdf', originalFormat: '', sizeBytes: 1024 }],
    ['non-string originalFormat', { fileName: 'report.pdf', originalFormat: null, sizeBytes: 1024 }],
    ['missing sizeBytes', { fileName: 'report.pdf', originalFormat: 'pdf' }],
    ['non-number sizeBytes', { fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: '1024' }],
    ['negative sizeBytes', { fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: -1 }],
    ['NaN sizeBytes', { fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: Number.NaN }],
    ['Infinity sizeBytes', { fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: Number.POSITIVE_INFINITY }],
    ['negative Infinity sizeBytes', { fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: Number.NEGATIVE_INFINITY }],
    ['inherited prototype fields', Object.create({ fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: 1024 })],
  ])('returns null for invalid input: %s', (_case, input) => {
    expect(fileDetails(input)).toBeNull();
  });
});

describe('fileDeclaration.documentDetailLine', () => {
  it('formats file name and size for valid details and returns null for null or foreign details', () => {
    expect(fileDetailLine({ fileName: 'report.pdf', originalFormat: 'pdf', sizeBytes: 2048 })).toBe('report.pdf・2.0 KB');
    expect(fileDetailLine(null)).toBeNull();

    expect(fileDeclaration.documentDetailLine?.(fileDocument({
      fileName: 'memo.txt', originalFormat: 'txt', sizeBytes: 512,
    }))).toBe('memo.txt・512 B');
    expect(fileDeclaration.documentDetailLine?.(fileDocument(null))).toBeNull();
    expect(fileDeclaration.documentDetailLine?.(fileDocument({ languageCode: 'en', languageName: 'English', subtitleKind: 'manual' }))).toBeNull();
  });
});
