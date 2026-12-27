// Broken, file sniffing crashes on malformed bytes, misclassifies disguised binary payloads as plain text, or misroutes Office and PDF files.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sniffKind } from '../../../src/domain/file-extraction/sniff.js';
import type { DetectedFileKind } from '../../../src/domain/file-extraction/types.js';
import { fileExtensionOf, isSupportedFileExtension } from '../../../src/shared/files/file-limits.js';
import { propertyOptions } from '../../support/property.js';

const OFFICE_EXTS = ['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt'] as const;
const TEXT_LIKE_EXTS = ['csv', 'html', 'htm', 'md', 'markdown', 'txt'] as const;
const SUPPORTED_EXTS = ['pdf', ...OFFICE_EXTS, ...TEXT_LIKE_EXTS] as const;
const UNSUPPORTED_EXTS = ['exe', 'zip', 'png', 'mp4', 'json', '7z', 'bin', 'rtf', ''] as const;

const VALID_KINDS: ReadonlySet<DetectedFileKind['kind']> = new Set([
  'pdf',
  'office',
  'encrypted_office',
  'csv',
  'html',
  'text',
  'unsupported',
]);

const VALID_SNIFFED: ReadonlySet<string | null> = new Set([
  null,
  'pdf',
  'pdf-invalid-header',
  'pdf-disguised',
  'zip-ooxml',
  'zip-other',
  'ole2-encrypted',
  'ole2-office',
  'ole2-other',
  'csv',
  'html',
  'text',
]);

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const OLE2_MAGIC = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const OLE2_ENCRYPTED_MARKER = Buffer.from('EncryptedPackage', 'utf16le');
const ZIP_HEADERS = [
  Uint8Array.from([0x50, 0x4b, 0x03, 0x04]),
  Uint8Array.from([0x50, 0x4b, 0x05, 0x06]),
  Uint8Array.from([0x50, 0x4b, 0x07, 0x08]),
] as const;
const OOXML_MARKERS = [
  Buffer.from('word/', 'ascii'),
  Buffer.from('xl/', 'ascii'),
  Buffer.from('ppt/', 'ascii'),
  Buffer.from('[Content_Types].xml', 'ascii'),
] as const;

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function withRandomSliceOffset(bytes: Uint8Array, prefixPad: number): Uint8Array {
  if (prefixPad === 0) return bytes;
  const full = new Uint8Array(prefixPad + bytes.length + 4);
  full.fill(0x50);
  full.set(bytes, prefixPad);
  return full.subarray(prefixPad, prefixPad + bytes.length);
}

const caseMutatedExtArb = (exts: readonly string[]) =>
  fc.tuple(fc.constantFrom(...exts), fc.constantFrom('lower', 'upper', 'mixed')).map(([ext, mode]) => {
    if (ext === '') return '';
    if (mode === 'upper') return ext.toUpperCase();
    if (mode === 'mixed') return ext.charAt(0).toUpperCase() + ext.slice(1).toLowerCase();
    return ext;
  });

const fileNameForExtArb = (exts: readonly string[]) =>
  fc
    .tuple(
      fc.constantFrom('', 'docs/', 'nested/dir/', 'C:\\Users\\demo\\', '/tmp/files/'),
      fc.constantFrom('report', 'archive.v2', '季度報告', 'file name'),
      caseMutatedExtArb(exts),
    )
    .map(([dir, stem, ext]) => (ext === '' ? `${dir}${stem}` : `${dir}${stem}.${ext}`));

const zipHeaderArb = fc.constantFrom(...ZIP_HEADERS);
const ooxmlMarkerArb = fc.constantFrom(...OOXML_MARKERS);

const weightedBytesArb = fc
  .tuple(
    fc.oneof(
      { weight: 3, arbitrary: fc.uint8Array({ minLength: 0, maxLength: 1400 }) },
      {
        weight: 2,
        arbitrary: fc
          .tuple(
            fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 1018 }), fc.integer({ min: 1024, max: 1300 })),
            fc.uint8Array({ minLength: 0, maxLength: 64 }),
          )
          .map(([offset, tail]) => concatBytes(new Uint8Array(offset).fill(0x20), PDF_MAGIC, tail)),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(zipHeaderArb, fc.uint8Array({ minLength: 0, maxLength: 64 }), fc.option(ooxmlMarkerArb, { nil: null }))
          .map(([header, body, marker]) => (marker ? concatBytes(header, body, marker) : concatBytes(header, body))),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(fc.uint8Array({ minLength: 0, maxLength: 64 }), fc.boolean())
          .map(([body, encrypted]) =>
            encrypted ? concatBytes(OLE2_MAGIC, body, OLE2_ENCRYPTED_MARKER) : concatBytes(OLE2_MAGIC, body),
          ),
      },
    ),
    fc.constantFrom(0, 1, 7, 16),
  )
  .map(([bytes, pad]) => withRandomSliceOffset(bytes, pad));

const anyFileNameArb = fc.oneof(
  { weight: 3, arbitrary: fileNameForExtArb(SUPPORTED_EXTS) },
  { weight: 2, arbitrary: fileNameForExtArb(UNSUPPORTED_EXTS) },
  { weight: 1, arbitrary: fc.constantFrom('.env', 'noext', 'trailing.', 'dir/.hidden', '') },
);

describe('sniffKind properties', () => {
  it('never throws and always returns valid enum fields with unsupported extensions mapping to unsupported/null', async () => {
    await fc.assert(
      fc.property(weightedBytesArb, anyFileNameArb, (bytes, fileName) => {
        const result = sniffKind(bytes, fileName);
        const expectedExt = fileExtensionOf(fileName);

        expect(VALID_KINDS.has(result.kind)).toBe(true);
        expect(VALID_SNIFFED.has(result.sniffed)).toBe(true);
        expect(result.ext).toBe(expectedExt);

        if (!isSupportedFileExtension(expectedExt)) {
          expect(result).toEqual({ kind: 'unsupported', ext: expectedExt, sniffed: null });
        }
      }),
      propertyOptions(150),
    );
  });

  it('rejects ZIP, OLE2 and leading %PDF- disguised payloads on text, CSV and HTML extensions while accepting plain content', async () => {
    const disguisedPayloadArb = fc.oneof(
      fc
        .tuple(zipHeaderArb, fc.uint8Array({ minLength: 0, maxLength: 120 }))
        .map(([header, rest]) => ({ bytes: concatBytes(header, rest), expectedSniffed: 'zip-other' })),
      fc
        .uint8Array({ minLength: 0, maxLength: 120 })
        .map((rest) => ({ bytes: concatBytes(OLE2_MAGIC, rest), expectedSniffed: 'ole2-other' })),
      fc
        .uint8Array({ minLength: 0, maxLength: 120 })
        .map((rest) => ({ bytes: concatBytes(PDF_MAGIC, rest), expectedSniffed: 'pdf-disguised' })),
    );

    await fc.assert(
      fc.property(disguisedPayloadArb, fileNameForExtArb(TEXT_LIKE_EXTS), fc.constantFrom(0, 5), ({ bytes, expectedSniffed }, fileName, pad) => {
        const result = sniffKind(withRandomSliceOffset(bytes, pad), fileName);
        expect(result.kind).toBe('unsupported');
        expect(result.sniffed).toBe(expectedSniffed);
      }),
      propertyOptions(150),
    );

    const plainTextBytesArb = fc
      .string({ minLength: 0, maxLength: 100 })
      .map((text) => new TextEncoder().encode(`plain:${text}`));

    await fc.assert(
      fc.property(plainTextBytesArb, fileNameForExtArb(TEXT_LIKE_EXTS), fc.constantFrom(0, 3), (bytes, fileName, pad) => {
        const result = sniffKind(withRandomSliceOffset(bytes, pad), fileName);
        const ext = fileExtensionOf(fileName);
        const expectedKind = ext === 'csv' ? 'csv' : ext === 'html' || ext === 'htm' ? 'html' : 'text';
        expect(result).toEqual({ kind: expectedKind, ext, sniffed: expectedKind });
      }),
      propertyOptions(150),
    );
  });

  it('classifies Office OLE2 encrypted, OLE2 plain, ZIP OOXML, ZIP non-OOXML and non-container payloads consistently', async () => {
    const officeNameArb = fileNameForExtArb(OFFICE_EXTS);
    const inertPaddingArb = fc.uint8Array({ minLength: 0, maxLength: 80, min: 0x20, max: 0x39 });

    await fc.assert(
      fc.property(officeNameArb, zipHeaderArb, ooxmlMarkerArb, inertPaddingArb, inertPaddingArb, fc.constantFrom(0, 8), (fileName, zipHeader, marker, before, after, pad) => {
        const encryptedBytes = withRandomSliceOffset(concatBytes(OLE2_MAGIC, before, OLE2_ENCRYPTED_MARKER, after), pad);
        expect(sniffKind(encryptedBytes, fileName)).toMatchObject({
          kind: 'encrypted_office',
          sniffed: 'ole2-encrypted',
        });

        const plainOle2Bytes = withRandomSliceOffset(concatBytes(OLE2_MAGIC, before, after), pad);
        expect(sniffKind(plainOle2Bytes, fileName)).toMatchObject({
          kind: 'office',
          sniffed: 'ole2-office',
        });

        const ooxmlBytes = withRandomSliceOffset(concatBytes(zipHeader, before, marker, after), pad);
        expect(sniffKind(ooxmlBytes, fileName)).toMatchObject({
          kind: 'office',
          sniffed: 'zip-ooxml',
        });

        const nonOoxmlZipBytes = withRandomSliceOffset(concatBytes(zipHeader, before, after), pad);
        expect(sniffKind(nonOoxmlZipBytes, fileName)).toMatchObject({
          kind: 'unsupported',
          sniffed: 'zip-other',
        });

        const nonContainerBytes = withRandomSliceOffset(concatBytes(Uint8Array.from([0x23, 0x20]), before), pad);
        expect(sniffKind(nonContainerBytes, fileName)).toMatchObject({
          kind: 'unsupported',
          sniffed: null,
        });
      }),
      propertyOptions(150),
    );
  });

  it('distinguishes PDF magic within the first 1024 bytes from magic appearing past byte 1024', async () => {
    const pdfNameArb = fileNameForExtArb(['pdf']);

    await fc.assert(
      fc.property(
        pdfNameArb,
        fc.integer({ min: 0, max: 1019 }),
        fc.integer({ min: 1024, max: 1300 }),
        fc.constantFrom(0, 4),
        (fileName, validOffset, lateOffset, pad) => {
          const validPdf = withRandomSliceOffset(concatBytes(new Uint8Array(validOffset).fill(0x20), PDF_MAGIC), pad);
          expect(sniffKind(validPdf, fileName)).toEqual({ kind: 'pdf', ext: 'pdf', sniffed: 'pdf' });

          const latePdf = withRandomSliceOffset(concatBytes(new Uint8Array(lateOffset).fill(0x20), PDF_MAGIC), pad);
          expect(sniffKind(latePdf, fileName)).toEqual({ kind: 'pdf', ext: 'pdf', sniffed: 'pdf-invalid-header' });
        },
      ),
      propertyOptions(150),
    );
  });
});
