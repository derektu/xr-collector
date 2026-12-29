// Broken, provided-HTML capture drops sourceType or crashes on non-HTML sources, or provided-file capture
// loses file details, collides keys across distinct files, mislabels sourceType, or drops extraction warnings.
import { describe, expect, it, vi } from 'vitest';
import { providedFileCapturer } from '../../../src/domain/sources/provided-file.js';
import { providedHtmlCapturer } from '../../../src/domain/sources/provided-html.js';
import type {
  CapturedFile,
  CapturedItem,
  FileImportingPlugin,
  ItemRef,
  ProvidedFile,
  ProvidedPage,
  UrlCollectingPlugin,
} from '../../../src/shared/sources/source-contract.js';

const ITEM_REF: ItemRef = { key: 'item-1', url: 'https://example.test/articles/1', title: null };

function urlPlugin(
  id: string,
  captureProvidedHtml?: (page: ProvidedPage) => Promise<CapturedItem>,
): UrlCollectingPlugin {
  return {
    id,
    label: id,
    icon: id,
    item: { noun: '項目', measureWord: '篇', keyPattern: /^[\w-]+$/u, documentType: 'Article' },
    frontmatter: { write: () => ({}), read: () => null },
    urlCollection: {
      kinds: [],
      requiresLogin: false,
      prompts: {
        anyInputHint: '', itemInputHint: '', subscriptionInputHint: '',
        itemPlaceholder: '', subscriptionPlaceholder: '', itemCardText: '',
      },
      jobKindNames: { item: `${id}.item` },
      owns: () => true,
      classify: () => ({ kind: 'item', ref: ITEM_REF }),
      parseItem: () => ITEM_REF,
      classifyFailure: () => 'skip',
      pacing: null,
      captureItem: async () => { throw new Error('unused'); },
      ...(captureProvidedHtml ? { captureProvidedHtml } : {}),
    },
  };
}

function filePlugin(
  captureFile: (file: ProvidedFile, signal?: AbortSignal) => Promise<CapturedFile>,
  close?: () => Promise<void>,
): FileImportingPlugin {
  return {
    id: 'file',
    label: 'File',
    icon: 'file',
    item: { noun: '檔案', measureWord: '份', keyPattern: /^[\w-]+$/u, documentType: 'File' },
    frontmatter: { write: () => ({}), read: () => null },
    fileImport: {
      extensions: ['csv', 'txt'],
      maxFileBytes: 1024 * 1024,
      captureFile,
      ...(close ? { close } : {}),
    },
  };
}

describe('providedHtmlCapturer', () => {
  it('attaches sourceType when a plugin captures provided HTML, returns null for sources without it, and rejects unknown types', async () => {
    const captureProvidedHtml = vi.fn(async (page: ProvidedPage): Promise<CapturedItem> => ({
      key: 'page-hash-1',
      sourceUrl: page.url,
      title: page.title ?? 'Captured Page',
      publisher: { id: null, name: 'Example' },
      publishedAt: null,
      bodyMarkdown: 'Extracted body.',
      contentExtent: 'full',
      details: null,
    }));
    const capturer = providedHtmlCapturer([
      urlPlugin('web', captureProvidedHtml),
      urlPlugin('youtube'),
    ]);

    const webResult = await capturer('web', {
      url: 'https://example.test/articles/1',
      html: '<article>hello</article>',
      title: 'My Page',
    });
    expect(webResult).toEqual({
      sourceType: 'web',
      key: 'page-hash-1',
      sourceUrl: 'https://example.test/articles/1',
      title: 'My Page',
      publisher: { id: null, name: 'Example' },
      publishedAt: null,
      bodyMarkdown: 'Extracted body.',
      contentExtent: 'full',
      details: null,
    });
    expect(captureProvidedHtml).toHaveBeenCalledOnce();

    const youtubeResult = await capturer('youtube', {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      html: '<html></html>',
    });
    expect(youtubeResult).toBeNull();

    await expect(capturer('unknown', {
      url: 'https://example.test/x',
      html: '<html></html>',
    })).rejects.toThrow('does not collect by address or is not assembled');
  });
});

describe('providedFileCapturer', () => {
  it('returns null when no plugin declares fileImport', () => {
    expect(providedFileCapturer([urlPlugin('web')])).toBeNull();
  });

  it('maps sourceType, distinct keys, details, warnings, AbortSignal, and close from the file-importing plugin', async () => {
    const close = vi.fn(async () => undefined);
    const captureFile = vi.fn(async (file: ProvidedFile): Promise<CapturedFile> => (
      file.fileName === 'report.csv'
        ? {
          key: 'sha-report-csv',
          title: 'report',
          bodyMarkdown: '| Col |\n| --- |\n| 1 |',
          details: { fileName: 'report.csv', originalFormat: 'csv', sizeBytes: file.sizeBytes },
          warnings: ['decoded_as_big5'],
        }
        : {
          key: 'sha-notes-txt',
          title: 'notes',
          bodyMarkdown: 'Plain note.',
          details: { fileName: 'notes.txt', originalFormat: 'txt', sizeBytes: file.sizeBytes },
          warnings: [],
        }
    ));
    const capturer = providedFileCapturer([urlPlugin('web'), filePlugin(captureFile, close)]);
    expect(capturer).not.toBeNull();

    const controller = new AbortController();
    const first = await capturer!.capture(
      { fileName: 'report.csv', filePath: '/tmp/a.bin', sizeBytes: 128 },
      controller.signal,
    );
    const second = await capturer!.capture(
      { fileName: 'notes.txt', filePath: '/tmp/b.bin', sizeBytes: 42 },
    );

    expect(first).toEqual({
      document: {
        sourceType: 'file',
        key: 'sha-report-csv',
        sourceUrl: null,
        title: 'report',
        publisher: null,
        publishedAt: null,
        bodyMarkdown: '| Col |\n| --- |\n| 1 |',
        contentExtent: 'full',
        details: { fileName: 'report.csv', originalFormat: 'csv', sizeBytes: 128 },
      },
      warnings: ['decoded_as_big5'],
    });
    expect(second).toEqual({
      document: {
        sourceType: 'file',
        key: 'sha-notes-txt',
        sourceUrl: null,
        title: 'notes',
        publisher: null,
        publishedAt: null,
        bodyMarkdown: 'Plain note.',
        contentExtent: 'full',
        details: { fileName: 'notes.txt', originalFormat: 'txt', sizeBytes: 42 },
      },
      warnings: [],
    });
    expect(first.document.key).not.toBe(second.document.key);
    expect(captureFile).toHaveBeenNthCalledWith(
      1,
      { fileName: 'report.csv', filePath: '/tmp/a.bin', sizeBytes: 128 },
      controller.signal,
    );

    await capturer!.close();
    expect(close).toHaveBeenCalledOnce();
  });
});
