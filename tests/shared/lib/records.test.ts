// Broken, an empty-string key slips past unknown-field guards or non-objects are read as plain records.
import { describe, expect, it } from 'vitest';
import { findUnknownKey, isRecord } from '../../../src/shared/lib/records.js';

describe('isRecord', () => {
  it('accepts plain objects and rejects null, arrays and primitives', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord('text')).toBe(false);
    expect(isRecord(42)).toBe(false);
  });
});

describe('findUnknownKey', () => {
  it('returns null when every key is permitted and returns the first disallowed key including empty string', () => {
    const allowed = new Set(['enabled', 'settings']);
    expect(findUnknownKey({}, allowed)).toBeNull();
    expect(findUnknownKey({ enabled: true }, allowed)).toBeNull();
    expect(findUnknownKey({ '': 1 }, allowed)).toBe('');
    expect(findUnknownKey({ '': 1, bogus: 2 }, allowed)).toBe('');
    expect(findUnknownKey({ enabled: true, bogus: 2 }, allowed)).toBe('bogus');
    expect(findUnknownKey({ '': 1, bogus: 2 }, (key) => key === 'enabled')).toBe('');
  });
});
