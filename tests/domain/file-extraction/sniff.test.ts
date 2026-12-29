// Broken, file sniffing crashes on malformed bytes, misclassifies disguised binary payloads as plain text, or misroutes Office and PDF files.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sniffKind } from '../../../src/domain/file-extraction/sniff.js';
import type { DetectedFileKind } from '../../../src/domain/file-extraction/types.js';
import { fileExtensionOf, isSupportedFileExtension } from '../../../src/shared/files/file-limits.js';
import { propertyOptions } from '../../support/property.js';

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const OLE2_MAGIC = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const OLE2_ENCRYPTED_MARKER = Buffer.from('EncryptedPackage', 'utf16le');
const ZIP_LOCAL = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_EMPTY = Uint8Array.from([0x50, 0x4b, 0x05, 0x06]);
const ZIP_SPANNED = Uint8Array.from([0x50, 0x4b, 0x07, 0x08]);

const VALID_KINDS: ReadonlySet<DetectedFileKind['kind']> = new Set([
  'pdf', 'office', 'encrypted_office', 'csv', 'html', 'text', 'unsupported',
]);
const VALID_SNIFFED: ReadonlySet<string | null> = new Set([
  null, 'pdf', 'pdf-invalid-header', 'pdf-disguised',
  'zip-ooxml', 'zip-other', 'ole2-encrypted', 'ole2-office', 'ole2-other',
  'csv', 'html', 'text',
]);

function concat(...chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function withOffset(bytes: Uint8Array, prefixPad: number): Uint8Array {
  const full = new Uint8Array(prefixPad + bytes.length + 4).fill(0x50);
  full.set(bytes, prefixPad);
  return full.subarray(prefixPad, prefixPad + bytes.length);
}

const enc = (text: string) => new TextEncoder().encode(text);

describe('sniffKind', () => {
  it.each<[string, Uint8Array, string, DetectedFileKind]>([
    ['PDF magic at offset 0', concat(PDF_MAGIC, enc('1.7')), 'C:\\Users\\demo\\REPORT.PDF', { kind: 'pdf', ext: 'pdf', sniffed: 'pdf' }],
    ['PDF magic ending at byte 1024 (offset 1019)', concat(new Uint8Array(1019).fill(0x20), PDF_MAGIC), 'doc.pdf', { kind: 'pdf', ext: 'pdf', sniffed: 'pdf' }],
    ['PDF magic straddling byte 1024 (offset 1020)', concat(new Uint8Array(1020).fill(0x20), PDF_MAGIC), 'doc.pdf', { kind: 'pdf', ext: 'pdf', sniffed: 'pdf-invalid-header' }],
    ['PDF magic past byte 1024 (offset 1024)', concat(new Uint8Array(1024).fill(0x20), PDF_MAGIC), 'doc.pdf', { kind: 'pdf', ext: 'pdf', sniffed: 'pdf-invalid-header' }],
    ['PDF without magic', enc('not a pdf'), 'empty.pdf', { kind: 'pdf', ext: 'pdf', sniffed: 'pdf-invalid-header' }],
    ['Office OOXML docx (PK 03 04 + word/)', concat(ZIP_LOCAL, enc('word/document.xml')), 'docs/report.DOCX', { kind: 'office', ext: 'docx', sniffed: 'zip-ooxml' }],
    ['Office OOXML xlsx (PK 05 06 + xl/)', concat(ZIP_EMPTY, enc('xl/workbook.xml')), 'sheet.xlsx', { kind: 'office', ext: 'xlsx', sniffed: 'zip-ooxml' }],
    ['Office OOXML pptx (PK 07 08 + ppt/)', concat(ZIP_SPANNED, enc('ppt/slides/slide1.xml')), 'deck.pptx', { kind: 'office', ext: 'pptx', sniffed: 'zip-ooxml' }],
    ['Office OOXML via [Content_Types].xml', concat(ZIP_LOCAL, enc('[Content_Types].xml')), 'deck.doc', { kind: 'office', ext: 'doc', sniffed: 'zip-ooxml' }],
    ['Office non-OOXML ZIP', concat(ZIP_LOCAL, enc('random.txt')), 'fake.docx', { kind: 'unsupported', ext: 'docx', sniffed: 'zip-other' }],
    ['Office OLE2 plain', concat(OLE2_MAGIC, enc('body')), 'legacy.xls', { kind: 'office', ext: 'xls', sniffed: 'ole2-office' }],
    ['Office OLE2 encrypted', concat(OLE2_MAGIC, enc('pad'), OLE2_ENCRYPTED_MARKER), 'secret.ppt', { kind: 'encrypted_office', ext: 'ppt', sniffed: 'ole2-encrypted' }],
    ['Office non-container payload', enc('# plain markdown'), 'fake.xlsx', { kind: 'unsupported', ext: 'xlsx', sniffed: null }],
    ['plain CSV', enc('a,b\n1,2\n'), 'data.CSV', { kind: 'csv', ext: 'csv', sniffed: 'csv' }],
    ['plain HTML', enc('<html><body>hi</body></html>'), 'page.htm', { kind: 'html', ext: 'htm', sniffed: 'html' }],
    ['plain Markdown', enc('# title'), 'nested/季度報告.markdown', { kind: 'text', ext: 'markdown', sniffed: 'text' }],
    ['plain TXT', enc('hello'), 'notes.txt', { kind: 'text', ext: 'txt', sniffed: 'text' }],
    ['disguised ZIP on text extension', concat(ZIP_LOCAL, enc('payload')), 'notes.txt', { kind: 'unsupported', ext: 'txt', sniffed: 'zip-other' }],
    ['disguised OLE2 on CSV extension', concat(OLE2_MAGIC, enc('payload')), 'data.csv', { kind: 'unsupported', ext: 'csv', sniffed: 'ole2-other' }],
    ['disguised PDF on HTML extension', concat(PDF_MAGIC, enc('1.7')), 'page.html', { kind: 'unsupported', ext: 'html', sniffed: 'pdf-disguised' }],
    ['unsupported extension', concat(PDF_MAGIC, enc('1.7')), 'archive.zip', { kind: 'unsupported', ext: 'zip', sniffed: null }],
    ['no extension', enc('hello'), '.env', { kind: 'unsupported', ext: '', sniffed: null }],
  ])('classifies %s (including non-zero byteOffset subarray)', (_label, bytes, fileName, expected) => {
    expect(sniffKind(bytes, fileName)).toEqual(expected);
    expect(sniffKind(withOffset(bytes, 7), fileName)).toEqual(expected);
  });

  it('never throws on arbitrary bytes and always returns valid enum fields', async () => {
    const fileNameArb = fc.constantFrom('a.pdf', 'b.docx', 'c.xls', 'd.csv', 'e.html', 'f.md', 'g.txt', 'h.bin', '');
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 1100 }), fileNameArb, fc.constantFrom(0, 5), (bytes, fileName, pad) => {
        const result = sniffKind(pad > 0 ? withOffset(bytes, pad) : bytes, fileName);
        const ext = fileExtensionOf(fileName);
        expect(VALID_KINDS.has(result.kind)).toBe(true);
        expect(VALID_SNIFFED.has(result.sniffed)).toBe(true);
        expect(result.ext).toBe(ext);
        if (!isSupportedFileExtension(ext)) {
          expect(result).toEqual({ kind: 'unsupported', ext, sniffed: null });
        }
      }),
      propertyOptions(100),
    );
  });
});
