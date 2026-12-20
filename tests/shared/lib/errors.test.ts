// Broken, error helpers either throw on non-object values, drop non-Error codes, or return empty UI messages.
import { describe, expect, it } from 'vitest';
import { errorCode, errorMessage, errorText } from '../../../src/shared/lib/errors.js';

describe('errors', () => {
  it('reads string error codes from Error instances and plain objects without throwing on primitives', () => {
    const nodeError = Object.assign(new Error('missing'), { code: 'ENOENT' });
    expect(errorCode(nodeError)).toBe('ENOENT');
    expect(errorCode({ code: 'WASM_ERR' })).toBe('WASM_ERR');
    expect(errorCode({ code: 42 })).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode(undefined)).toBeUndefined();
    expect(errorCode('ENOENT')).toBeUndefined();
  });

  it('extracts error messages for technical logs and falls back to String(error)', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage(new Error(''))).toBe('');
    expect(errorMessage('raw')).toBe('raw');
    expect(errorMessage(null)).toBe('null');
  });

  it('falls back when an Error has an empty message or the thrown value is not an Error', () => {
    expect(errorText(new Error('失敗細節'), '預設訊息')).toBe('失敗細節');
    expect(errorText(new Error(''), '預設訊息')).toBe('預設訊息');
    expect(errorText('not an error', '預設訊息')).toBe('預設訊息');
    expect(errorText(null, '預設訊息')).toBe('預設訊息');
  });
});
