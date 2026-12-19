// Broken, the AddFile dialog lets unsupported or oversized files through, misreports failure chips,
// exceeds concurrency limits, or formats the completion summary incorrectly.
import { describe, expect, it } from 'vitest';
import {
  createFileEntries,
  fileFailureLabel,
  fileImportConfig,
  formatImportSummary,
  runWithConcurrency,
} from '../../../../src/transport/web/adding/add-file.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';

function fakeFile(name: string, size: number): File {
  const file = new File(['x'], name);
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('AddFile presentation and queue helpers', () => {
  it('validates supported extensions and size limit when files are selected', () => {
    const config = fileImportConfig(PRODUCT_DECLARATIONS);
    let id = 1;
    const entries = createFileEntries([
      fakeFile('2330-台積電_2025年報.pdf', 6_800_000),
      fakeFile('report.DOCX', 120_000),
      fakeFile('條文.odt', 31_000),
      fakeFile('錄影.mp4', 60 * 1024 * 1024),
    ], () => id++, config);

    expect(entries.map((entry) => [entry.ext, entry.status, entry.status === 'invalid' ? entry.invalidLabel : null])).toEqual([
      ['pdf', 'ready', null],
      ['docx', 'ready', null],
      ['odt', 'invalid', '不支援'],
      ['mp4', 'invalid', '超過 50 MB'],
    ]);
    expect(entries[0]).not.toHaveProperty('invalidLabel');
    expect(entries[0]).not.toHaveProperty('documentId');
    expect(config.accept).toContain('.pdf');
    expect(config.accept).toContain('.docx');
    expect(config.accept).not.toContain('.odt');

    const customLimit = createFileEntries(
      [fakeFile('custom.pdf', 12 * 1024 * 1024)],
      () => id++,
      { extensions: config.extensions, maxFileBytes: 10 * 1024 * 1024 },
    );
    expect(customLimit[0]).toMatchObject({ status: 'invalid', invalidLabel: '超過 10 MB' });
  });

  it('maps every file extraction error code to its short failure chip label', () => {
    const config = fileImportConfig(PRODUCT_DECLARATIONS);
    expect(fileFailureLabel('encrypted_file', config.failureLabels)).toBe('需要密碼');
    expect(fileFailureLabel('too_many_pages', config.failureLabels)).toBe('超過上限');
    expect(fileFailureLabel('output_too_large', config.failureLabels)).toBe('超過上限');
    expect(fileFailureLabel('no_extractable_text', config.failureLabels)).toBe('無可擷取文字');
    expect(fileFailureLabel('malformed_file', config.failureLabels)).toBe('檔案損毀');
    expect(fileFailureLabel('unknown_code', config.failureLabels)).toBe('擷取失敗');
  });

  it('formats the completion summary with non-zero buckets', () => {
    expect(formatImportSummary([
      { status: 'created' },
      { status: 'existing' },
      { status: 'created' },
      { status: 'failed' },
    ])).toBe('已加入 2 份 · 已存在 1 份 · 失敗 1 份');
    expect(formatImportSummary([{ status: 'created' }])).toBe('已加入 1 份');
  });

  it('bounds concurrent uploads and stops starting new items once aborted', async () => {
    const releases: Array<() => void> = [];
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    const controller = new AbortController();

    const done = runWithConcurrency([1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((resolve) => {
        releases.push(() => {
          running -= 1;
          resolve();
        });
      });
    }, controller.signal);

    expect(started).toEqual([1, 2]);
    expect(peak).toBe(2);

    controller.abort();
    while (releases.length > 0) releases.shift()!();
    await done;

    expect(started).toEqual([1, 2]);
  });
});
