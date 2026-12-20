import { errorMessage } from '../../shared/lib/errors.js';
import type { FileExtractionErrorCode } from './types.js';

export type DecodedTextResult =
  | { ok: true; encoding: string; text: string }
  | { ok: false; code: FileExtractionErrorCode; message: string };

export function decodeTextBytes(bytes: Uint8Array): DecodedTextResult {
  let text = '';
  let encoding = 'utf-8';

  try {
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      encoding = 'utf-8-bom';
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3));
    } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      encoding = 'utf-16le';
      text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2));
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      encoding = 'utf-16be';
      text = new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2));
    } else {
      try {
        encoding = 'utf-8';
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        encoding = 'big5';
        text = new TextDecoder('big5', { fatal: false }).decode(bytes);
      }
    }
  } catch (error) {
    const detail = errorMessage(error);
    return { ok: false, code: 'unsupported_encoding', message: `文字編碼無法解碼（${detail}）。` };
  }

  if (text.includes('\u0000')) {
    return { ok: false, code: 'unsupported_format', message: '檔案包含二進位內容，不是純文字檔。' };
  }

  if (encoding === 'big5' && text.length > 0) {
    let repl = 0;
    let ctrl = 0;
    for (let i = 0; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (c === 0xfffd) repl += 1;
      else if ((c >= 0x01 && c <= 0x08) || (c >= 0x0e && c <= 0x1f)) ctrl += 1;
    }
    if (repl / text.length >= 0.05 || ctrl / text.length >= 0.02) {
      return {
        ok: false,
        code: 'unsupported_encoding',
        message: `非 UTF-8 檔案以 Big5 解碼後仍含大量無效字元（U+FFFD=${repl}, ctrl=${ctrl}）。`,
      };
    }
  }

  return {
    ok: true,
    encoding,
    text: text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n'),
  };
}
