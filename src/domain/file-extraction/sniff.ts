import { fileExtensionOf, isSupportedFileExtension } from '../../shared/files/file-limits.js';
import type { DetectedFileKind } from './types.js';

const OFFICE_BINARY_EXTENSIONS: ReadonlySet<string> = new Set(['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt']);
const HTML_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm']);
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown', 'txt']);

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const OLE2_ENCRYPTED_MARKER = Buffer.from('EncryptedPackage', 'utf16le');
const OOXML_MARKERS = [
  Buffer.from('word/', 'ascii'),
  Buffer.from('xl/', 'ascii'),
  Buffer.from('ppt/', 'ascii'),
  Buffer.from('[Content_Types].xml', 'ascii'),
];

function hasPdfHeader(bytes: Uint8Array): boolean {
  const scanLen = Math.min(bytes.length, 1024);
  return Buffer.from(bytes.buffer, bytes.byteOffset, scanLen).includes(PDF_MAGIC);
}

function startsWithPdfMagic(bytes: Uint8Array): boolean {
  return bytes.length >= PDF_MAGIC.length
    && Buffer.from(bytes.buffer, bytes.byteOffset, PDF_MAGIC.length).equals(PDF_MAGIC);
}

function isZipContainer(bytes: Uint8Array): boolean {
  return bytes.length >= 4
    && bytes[0] === 0x50 && bytes[1] === 0x4b
    && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
    && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08);
}

function isOle2Container(bytes: Uint8Array): boolean {
  return bytes.length >= 8
    && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
    && bytes[4] === 0xa1 && bytes[5] === 0xb1 && bytes[6] === 0x1a && bytes[7] === 0xe1;
}

function looksLikeOoxmlZip(bytes: Uint8Array): boolean {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return OOXML_MARKERS.some((marker) => buf.includes(marker));
}

function hasOle2EncryptedMarker(bytes: Uint8Array): boolean {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return buf.includes(OLE2_ENCRYPTED_MARKER);
}

export function sniffKind(bytes: Uint8Array, fileNameOrPath: string): DetectedFileKind {
  const ext = fileExtensionOf(fileNameOrPath);
  if (!isSupportedFileExtension(ext)) {
    return { kind: 'unsupported', ext, sniffed: null };
  }

  if (ext === 'pdf') {
    if (hasPdfHeader(bytes)) return { kind: 'pdf', ext, sniffed: 'pdf' };
    return { kind: 'pdf', ext, sniffed: 'pdf-invalid-header' };
  }

  if (OFFICE_BINARY_EXTENSIONS.has(ext)) {
    if (isZipContainer(bytes)) {
      if (looksLikeOoxmlZip(bytes)) return { kind: 'office', ext, sniffed: 'zip-ooxml' };
      return { kind: 'unsupported', ext, sniffed: 'zip-other' };
    }
    if (isOle2Container(bytes)) {
      if (hasOle2EncryptedMarker(bytes)) return { kind: 'encrypted_office', ext, sniffed: 'ole2-encrypted' };
      return { kind: 'office', ext, sniffed: 'ole2-office' };
    }
    return { kind: 'unsupported', ext, sniffed: null };
  }

  if (isZipContainer(bytes)) return { kind: 'unsupported', ext, sniffed: 'zip-other' };
  if (isOle2Container(bytes)) return { kind: 'unsupported', ext, sniffed: 'ole2-other' };
  if (startsWithPdfMagic(bytes)) return { kind: 'unsupported', ext, sniffed: 'pdf-disguised' };

  if (ext === 'csv') return { kind: 'csv', ext, sniffed: 'csv' };
  if (HTML_EXTENSIONS.has(ext)) return { kind: 'html', ext, sniffed: 'html' };
  if (TEXT_EXTENSIONS.has(ext)) return { kind: 'text', ext, sniffed: 'text' };

  return { kind: 'unsupported', ext, sniffed: null };
}
