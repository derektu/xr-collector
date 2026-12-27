// Broken, text decoding crashes on corrupt byte streams, leaks NUL bytes or CR line endings into extracted text, or corrupts valid UTF-8 round-trips.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeTextBytes } from '../../../src/domain/file-extraction/text-decode.js';
import { propertyOptions } from '../../support/property.js';

const UTF8_BOM = Uint8Array.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Uint8Array.from([0xff, 0xfe]);
const UTF16BE_BOM = Uint8Array.from([0xfe, 0xff]);
const encoder = new TextEncoder();
const big5Decoder = new TextDecoder('big5', { fatal: false });

const VALID_ERROR_CODES = new Set(['unsupported_encoding', 'unsupported_format']);

const BIG5_CHAR_PAIRS = [
  Uint8Array.from([0xa4, 0xa4]),
  Uint8Array.from([0xa4, 0xe5]),
  Uint8Array.from([0xa5, 0x78]),
  Uint8Array.from([0xc6, 0x57]),
  Uint8Array.from([0xb4, 0xfa]),
  Uint8Array.from([0xb8, 0xd5]),
] as const;

const BIG5_VALID_CHUNKS = [
  ...BIG5_CHAR_PAIRS,
  Uint8Array.from([0x0a]),
  Uint8Array.from([0x0d, 0x0a]),
  Uint8Array.from([0x20]),
] as const;

const BIG5_REPLACEMENT_SEQS = [
  Uint8Array.from([0x81, 0x20]),
  Uint8Array.from([0x82, 0x20]),
  Uint8Array.from([0x83, 0x20]),
  Uint8Array.from([0x84, 0x20]),
] as const;

const BIG5_CONTROL_BYTES = [0x01, 0x02, 0x03, 0x07, 0x08, 0x0e, 0x1b, 0x1f] as const;

const TRUNCATED_UTF8_CHUNKS = [
  Uint8Array.from([0xc3]),
  Uint8Array.from([0xe4, 0xb8]),
  Uint8Array.from([0xf0, 0x9f, 0x99]),
  Uint8Array.from([0x80, 0xbf]),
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
  full.fill(0x00);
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
    if (endian === 'le') {
      out[i * 2] = unit & 0xff;
      out[i * 2 + 1] = unit >> 8;
    } else {
      out[i * 2] = unit >> 8;
      out[i * 2 + 1] = unit & 0xff;
    }
  }
  return out;
}

function measureBig5Noise(bytes: Uint8Array): { replRatio: number; ctrlRatio: number } {
  const decoded = big5Decoder.decode(bytes);
  let repl = 0;
  let ctrl = 0;
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code === 0xfffd) repl += 1;
    else if ((code >= 0x01 && code <= 0x08) || (code >= 0x0e && code <= 0x1f)) ctrl += 1;
  }
  return {
    replRatio: decoded.length > 0 ? repl / decoded.length : 0,
    ctrlRatio: decoded.length > 0 ? ctrl / decoded.length : 0,
  };
}

const cleanTextTokenArb = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom(
      '台積電', '台灣', 'Hello', 'café', '日本語', '한국어', '🙂', '👨‍👩‍👧', '\u{20000}',
      '\n', '\r\n', '\r', '\t', ' ', '12345', 'a/b', '。',
    ),
  },
  {
    weight: 2,
    arbitrary: fc
      .string({ minLength: 0, maxLength: 16 })
      .filter((value) => !value.includes('\u0000') && !hasUnpairedSurrogate(value)),
  },
);

const cleanTextArb = fc
  .array(cleanTextTokenArb, { minLength: 0, maxLength: 16 })
  .map((parts) => parts.join(''));

const weightedBytesArb = fc
  .tuple(
    fc.oneof(
      { weight: 3, arbitrary: fc.uint8Array({ minLength: 0, maxLength: 200 }) },
      { weight: 2, arbitrary: cleanTextArb.map((text) => encoder.encode(text)) },
      { weight: 2, arbitrary: cleanTextArb.map((text) => concatBytes(UTF8_BOM, encoder.encode(text))) },
      { weight: 2, arbitrary: cleanTextArb.map((text) => concatBytes(UTF16LE_BOM, encodeUtf16(text, 'le'))) },
      { weight: 2, arbitrary: cleanTextArb.map((text) => concatBytes(UTF16BE_BOM, encodeUtf16(text, 'be'))) },
      {
        weight: 2,
        arbitrary: fc
          .tuple(fc.constantFrom(UTF8_BOM, new Uint8Array()), cleanTextArb, fc.constantFrom(...TRUNCATED_UTF8_CHUNKS))
          .map(([bom, text, tail]) => concatBytes(bom, encoder.encode(text), tail)),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(fc.constantFrom(UTF16LE_BOM, UTF16BE_BOM), fc.uint8Array({ minLength: 1, maxLength: 31 }))
          .map(([bom, raw]) => concatBytes(bom, raw)),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(cleanTextArb, cleanTextArb)
          .map(([a, b]) => concatBytes(encoder.encode(a), Uint8Array.from([0x00]), encoder.encode(b))),
      },
      {
        weight: 2,
        arbitrary: fc
          .array(fc.constantFrom(...BIG5_VALID_CHUNKS), { minLength: 1, maxLength: 12 })
          .map((chunks) => concatBytes(...chunks)),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(
            fc.array(fc.constantFrom(...BIG5_CHAR_PAIRS), { minLength: 10, maxLength: 20 }),
            fc.array(fc.constantFrom(...BIG5_REPLACEMENT_SEQS), { minLength: 2, maxLength: 5 }),
          )
          .map(([good, bad]) => concatBytes(...good, ...bad)),
      },
    ),
    fc.constantFrom(0, 3, 9),
  )
  .map(([bytes, pad]) => withRandomSliceOffset(bytes, pad));

describe('decodeTextBytes properties', () => {
  it('never throws and returns a valid result with no NUL bytes or CR line endings on success', async () => {
    await fc.assert(
      fc.property(weightedBytesArb, (bytes) => {
        const result = decodeTextBytes(bytes);
        if (result.ok) {
          expect(typeof result.encoding).toBe('string');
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

        const withBom = decodeTextBytes(withRandomSliceOffset(concatBytes(UTF8_BOM, encoder.encode(text)), pad));
        expect(withBom).toEqual({ ok: true, encoding: 'utf-8-bom', text: expected });

        if (!text.startsWith('\uFEFF')) {
          const withoutBom = decodeTextBytes(withRandomSliceOffset(encoder.encode(text), pad));
          expect(withoutBom).toEqual({ ok: true, encoding: 'utf-8', text: expected });
        }

        const utf16Le = decodeTextBytes(withRandomSliceOffset(concatBytes(UTF16LE_BOM, encodeUtf16(text, 'le')), pad));
        expect(utf16Le).toEqual({ ok: true, encoding: 'utf-16le', text: expected });

        const utf16Be = decodeTextBytes(withRandomSliceOffset(concatBytes(UTF16BE_BOM, encodeUtf16(text, 'be')), pad));
        expect(utf16Be).toEqual({ ok: true, encoding: 'utf-16be', text: expected });
      }),
      propertyOptions(150),
    );
  });

  it('rejects UTF-8 and UTF-16 payloads containing NUL bytes as unsupported_format', async () => {
    const modeArb = fc.constantFrom('utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be');

    await fc.assert(
      fc.property(cleanTextArb, cleanTextArb, modeArb, fc.constantFrom(0, 5), (before, after, mode, pad) => {
        const withNul = `${before}\u0000${after}`;
        const raw =
          mode === 'utf-8'
            ? encoder.encode(withNul)
            : mode === 'utf-8-bom'
              ? concatBytes(UTF8_BOM, encoder.encode(withNul))
              : mode === 'utf-16le'
                ? concatBytes(UTF16LE_BOM, encodeUtf16(withNul, 'le'))
                : concatBytes(UTF16BE_BOM, encodeUtf16(withNul, 'be'));

        const result = decodeTextBytes(withRandomSliceOffset(raw, pad));
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(VALID_ERROR_CODES.has(result.code)).toBe(true);
          expect(result.code).toBe('unsupported_format');
        }
      }),
      propertyOptions(150),
    );
  });

  it('accepts valid Big5 payloads and rejects Big5 streams exceeding either U+FFFD or control-character thresholds near the boundary', async () => {
    const validBig5Arb = fc
      .tuple(
        fc.constantFrom(...BIG5_CHAR_PAIRS),
        fc.array(fc.constantFrom(...BIG5_VALID_CHUNKS), { minLength: 0, maxLength: 10 }),
      )
      .map(([first, rest]) => concatBytes(first, ...rest));

    await fc.assert(
      fc.property(validBig5Arb, fc.constantFrom(0, 2), (bytes, pad) => {
        const result = decodeTextBytes(withRandomSliceOffset(bytes, pad));
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.encoding).toBe('big5');
          expect(result.text.includes('\u0000')).toBe(false);
          expect(result.text.includes('\r')).toBe(false);
        }
      }),
      propertyOptions(150),
    );

    const pureReplacementBig5Arb = fc
      .tuple(
        fc.array(fc.constantFrom(...BIG5_CHAR_PAIRS), { minLength: 20, maxLength: 36 }),
        fc.array(fc.constantFrom(...BIG5_REPLACEMENT_SEQS), { minLength: 2, maxLength: 4 }),
      )
      .map(([good, bad]) => concatBytes(...good, ...bad))
      .filter((bytes) => {
        const { replRatio, ctrlRatio } = measureBig5Noise(bytes);
        return ctrlRatio === 0 && replRatio >= 0.06 && replRatio <= 0.15;
      });

    await fc.assert(
      fc.property(pureReplacementBig5Arb, fc.constantFrom(0, 3), (bytes, pad) => {
        const result = decodeTextBytes(withRandomSliceOffset(bytes, pad));
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe('unsupported_encoding');
        }
      }),
      propertyOptions(150),
    );

    const pureControlBig5Arb = fc
      .tuple(
        fc.array(fc.constantFrom(...BIG5_CHAR_PAIRS), { minLength: 22, maxLength: 40 }),
        fc.array(fc.constantFrom(...BIG5_CONTROL_BYTES), { minLength: 1, maxLength: 3 }),
      )
      .map(([good, ctrls]) => concatBytes(...good, Uint8Array.from(ctrls)))
      .filter((bytes) => {
        const { replRatio, ctrlRatio } = measureBig5Noise(bytes);
        return replRatio === 0 && ctrlRatio >= 0.03 && ctrlRatio <= 0.1;
      });

    await fc.assert(
      fc.property(pureControlBig5Arb, fc.constantFrom(0, 3), (bytes, pad) => {
        const result = decodeTextBytes(withRandomSliceOffset(bytes, pad));
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe('unsupported_encoding');
        }
      }),
      propertyOptions(150),
    );

    const truncatedBomArb = fc.oneof(
      fc.tuple(cleanTextArb, fc.constantFrom(...TRUNCATED_UTF8_CHUNKS)).map(([text, bad]) =>
        concatBytes(UTF8_BOM, encoder.encode(text), bad),
      ),
      fc.tuple(fc.constantFrom(UTF16LE_BOM, UTF16BE_BOM), cleanTextArb).map(([bom, text]) =>
        concatBytes(bom, encodeUtf16(text, bom === UTF16LE_BOM ? 'le' : 'be'), Uint8Array.from([0x41])),
      ),
    );

    await fc.assert(
      fc.property(truncatedBomArb, fc.constantFrom(0, 3), (bytes, pad) => {
        const result = decodeTextBytes(withRandomSliceOffset(bytes, pad));
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe('unsupported_encoding');
        }
      }),
      propertyOptions(150),
    );
  });
});
