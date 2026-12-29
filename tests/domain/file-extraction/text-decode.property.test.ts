// Broken, text decoding crashes on corrupt byte streams, leaks NUL bytes or CR line endings into extracted text, or corrupts valid UTF-8 round-trips.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeTextBytes } from '../../../src/domain/file-extraction/text-decode.js';
import { propertyOptions } from '../../support/property.js';

const UTF8_BOM = Uint8Array.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Uint8Array.from([0xff, 0xfe]);
const UTF16BE_BOM = Uint8Array.from([0xfe, 0xff]);
const encoder = new TextEncoder();

const VALID_ERROR_CODES = new Set(['unsupported_encoding', 'unsupported_format']);

const BIG5_ZHONG = Uint8Array.from([0xa4, 0xa4]);
const BIG5_WEN = Uint8Array.from([0xa4, 0xe5]);
const BIG5_INVALID_BYTE = Uint8Array.from([0x81]);

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function repeatBytes(chunk: Uint8Array, times: number): Uint8Array {
  const out = new Uint8Array(chunk.length * times);
  for (let i = 0; i < times; i += 1) out.set(chunk, i * chunk.length);
  return out;
}

function withSliceOffset(bytes: Uint8Array, prefixPad: number): Uint8Array {
  if (prefixPad === 0) return bytes;
  const full = new Uint8Array(prefixPad + bytes.length + 4);
  full.set(bytes, prefixPad);
  return full.subarray(prefixPad, prefixPad + bytes.length);
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function encodeUtf16(text: string, endian: 'le' | 'be'): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    out[i * 2] = endian === 'le' ? unit & 0xff : unit >> 8;
    out[i * 2 + 1] = endian === 'le' ? unit >> 8 : unit & 0xff;
  }
  return out;
}

const cleanTextTokenArb = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom(
      '台積電', '台灣', 'Hello', 'café', '日本語', '🙂', '👨‍👩‍👧', '\u{20000}',
      '\n', '\r\n', '\r', '\t', ' ', '12345', '。',
    ),
  },
  {
    weight: 2,
    arbitrary: fc
      .string({ minLength: 0, maxLength: 16 })
      .filter((value) => !value.includes('\u0000') && !hasUnpairedSurrogate(value)),
  },
);

const cleanTextArb = fc.array(cleanTextTokenArb, { minLength: 0, maxLength: 16 }).map((parts) => parts.join(''));

describe('decodeTextBytes properties', () => {
  it('never throws and returns a valid result with no NUL bytes or CR line endings on success', async () => {
    const bytesArb = fc.oneof(
      { weight: 3, arbitrary: fc.uint8Array({ minLength: 0, maxLength: 200 }) },
      { weight: 1, arbitrary: cleanTextArb.map((text) => concatBytes(UTF8_BOM, encoder.encode(text))) },
      { weight: 1, arbitrary: cleanTextArb.map((text) => concatBytes(UTF16LE_BOM, encodeUtf16(text, 'le'))) },
      { weight: 1, arbitrary: cleanTextArb.map((text) => concatBytes(UTF16BE_BOM, encodeUtf16(text, 'be'))) },
    );

    await fc.assert(
      fc.property(bytesArb, fc.constantFrom(0, 5), (bytes, pad) => {
        const result = decodeTextBytes(withSliceOffset(bytes, pad));
        if (result.ok) {
          expect(result.encoding.length).toBeGreaterThan(0);
          expect(result.text.includes('\u0000')).toBe(false);
          expect(result.text.includes('\r')).toBe(false);
        } else {
          expect(VALID_ERROR_CODES.has(result.code)).toBe(true);
          expect(result.message.length).toBeGreaterThan(0);
        }
      }),
      propertyOptions(150),
    );
  });

  it('round-trips any NUL-free valid UTF-8 and UTF-16 BOM text while normalizing CRLF and CR to LF', async () => {
    await fc.assert(
      fc.property(cleanTextArb, fc.constantFrom(0, 4), (text, pad) => {
        const expected = text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');

        expect(decodeTextBytes(withSliceOffset(concatBytes(UTF8_BOM, encoder.encode(text)), pad)))
          .toEqual({ ok: true, encoding: 'utf-8-bom', text: expected });

        if (!text.startsWith('\uFEFF')) {
          expect(decodeTextBytes(withSliceOffset(encoder.encode(text), pad)))
            .toEqual({ ok: true, encoding: 'utf-8', text: expected });
        }

        expect(decodeTextBytes(withSliceOffset(concatBytes(UTF16LE_BOM, encodeUtf16(text, 'le')), pad)))
          .toEqual({ ok: true, encoding: 'utf-16le', text: expected });

        expect(decodeTextBytes(withSliceOffset(concatBytes(UTF16BE_BOM, encodeUtf16(text, 'be')), pad)))
          .toEqual({ ok: true, encoding: 'utf-16be', text: expected });
      }),
      propertyOptions(150),
    );
  });

  it('rejects UTF-8 and UTF-16 payloads containing NUL bytes as unsupported_format', async () => {
    const modeArb = fc.constantFrom('utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be');
    await fc.assert(
      fc.property(cleanTextArb, cleanTextArb, modeArb, fc.constantFrom(0, 5), (before, after, mode, pad) => {
        const withNul = `${before}\u0000${after}`;
        const raw = mode === 'utf-8'
          ? encoder.encode(withNul)
          : mode === 'utf-8-bom'
            ? concatBytes(UTF8_BOM, encoder.encode(withNul))
            : mode === 'utf-16le'
              ? concatBytes(UTF16LE_BOM, encodeUtf16(withNul, 'le'))
              : concatBytes(UTF16BE_BOM, encodeUtf16(withNul, 'be'));

        const result = decodeTextBytes(withSliceOffset(raw, pad));
        expect(result).toMatchObject({ ok: false, code: 'unsupported_format' });
      }),
      propertyOptions(150),
    );
  });

  it.each<[string, Uint8Array, { ok: true; encoding: string; text?: string } | { ok: false; code: string }]>([
    ['valid Big5 with CRLF normalized to LF', concatBytes(BIG5_ZHONG, BIG5_WEN, Uint8Array.from([0x0d, 0x0a])), { ok: true, encoding: 'big5', text: '中文\n' }],
    ['Big5 just below 5% U+FFFD threshold (1/21)', concatBytes(repeatBytes(BIG5_ZHONG, 20), BIG5_INVALID_BYTE), { ok: true, encoding: 'big5' }],
    ['Big5 at 5% U+FFFD threshold (1/20)', concatBytes(repeatBytes(BIG5_ZHONG, 19), BIG5_INVALID_BYTE), { ok: false, code: 'unsupported_encoding' }],
    ['Big5 just below 2% control-byte threshold (1/51)', concatBytes(repeatBytes(BIG5_ZHONG, 50), Uint8Array.from([0x07])), { ok: true, encoding: 'big5' }],
    ['Big5 at 2% control-byte threshold (1/50)', concatBytes(repeatBytes(BIG5_ZHONG, 49), Uint8Array.from([0x07])), { ok: false, code: 'unsupported_encoding' }],
    ['truncated UTF-8 BOM sequence', concatBytes(UTF8_BOM, Uint8Array.from([0xe4, 0xb8])), { ok: false, code: 'unsupported_encoding' }],
    ['truncated UTF-16LE BOM odd byte', concatBytes(UTF16LE_BOM, Uint8Array.from([0x41])), { ok: false, code: 'unsupported_encoding' }],
    ['truncated UTF-16BE BOM odd byte', concatBytes(UTF16BE_BOM, Uint8Array.from([0x41])), { ok: false, code: 'unsupported_encoding' }],
  ])('handles Big5 thresholds and truncated BOMs: %s', (_label, bytes, expected) => {
    expect(decodeTextBytes(withSliceOffset(bytes, 3))).toMatchObject(expected);
  });
});
