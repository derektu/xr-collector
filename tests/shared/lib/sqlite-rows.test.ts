// Broken, a corrupt or changed SQLite query result silently leaks wrong types or undefined into catalog and search results.
import { describe, expect, it } from 'vitest';
import { requireSqlRow, sqlNullableString, sqlNumber, sqlOneOf, sqlString } from '../../../src/shared/lib/sqlite-rows.js';

describe('sqlite-rows', () => {
  it('requireSqlRow returns the row and throws when undefined', () => {
    const row = { n: 3 };
    expect(requireSqlRow(row, 'docs count')).toBe(row);
    expect(() => requireSqlRow(undefined, 'docs count')).toThrow(/docs count.*undefined/u);
  });

  it('sqlString returns strings and rejects missing columns or non-strings', () => {
    expect(sqlString({ id: 'youtube:abc' }, 'id')).toBe('youtube:abc');
    expect(sqlString({ id: '' }, 'id')).toBe('');
    expect(() => sqlString({}, 'id')).toThrow(/Missing.*"id"/u);
    expect(() => sqlString({ id: undefined }, 'id')).toThrow(/"id".*undefined/u);
    expect(() => sqlString({ id: null }, 'id')).toThrow(/"id".*null/u);
    expect(() => sqlString({ id: 42 }, 'id')).toThrow(/"id".*number/u);
    expect(() => sqlString({ id: true }, 'id')).toThrow(/"id".*boolean/u);
  });

  it('sqlNullableString returns strings or null and rejects missing columns or other types', () => {
    expect(sqlNullableString({ publisherId: 'UC-1' }, 'publisherId')).toBe('UC-1');
    expect(sqlNullableString({ publisherId: null }, 'publisherId')).toBeNull();
    expect(() => sqlNullableString({}, 'publisherId')).toThrow(/Missing.*"publisherId"/u);
    expect(() => sqlNullableString({ publisherId: undefined }, 'publisherId')).toThrow(/"publisherId".*undefined/u);
    expect(() => sqlNullableString({ publisherId: 123 }, 'publisherId')).toThrow(/"publisherId".*number/u);
  });

  it('sqlNumber returns finite numbers and rejects missing columns, non-numbers and non-finite numbers', () => {
    expect(sqlNumber({ n: 0 }, 'n')).toBe(0);
    expect(sqlNumber({ mtimeMs: 1234.5 }, 'mtimeMs')).toBe(1234.5);
    expect(() => sqlNumber({}, 'n')).toThrow(/Missing.*"n"/u);
    expect(() => sqlNumber({ n: undefined }, 'n')).toThrow(/"n".*undefined/u);
    expect(() => sqlNumber({ n: null }, 'n')).toThrow(/"n".*null/u);
    expect(() => sqlNumber({ n: '5' }, 'n')).toThrow(/"n".*string/u);
    expect(() => sqlNumber({ n: 5n }, 'n')).toThrow(/"n".*bigint/u);
    expect(() => sqlNumber({ n: Number.NaN }, 'n')).toThrow(/"n".*NaN/u);
    expect(() => sqlNumber({ n: Number.POSITIVE_INFINITY }, 'n')).toThrow(/"n".*Infinity/u);
    expect(() => sqlNumber({ n: Number.NEGATIVE_INFINITY }, 'n')).toThrow(/"n".*-Infinity/u);
  });

  it('sqlOneOf returns allowed values and rejects missing columns, non-strings and unknown values', () => {
    const allowed = ['draft', 'published'] as const;
    expect(sqlOneOf({ status: 'draft' }, 'status', allowed)).toBe('draft');
    expect(sqlOneOf({ status: 'published' }, 'status', allowed)).toBe('published');
    expect(() => sqlOneOf({}, 'status', allowed)).toThrow(/Missing.*"status"/u);
    expect(() => sqlOneOf({ status: null }, 'status', allowed)).toThrow(/"status".*null/u);
    expect(() => sqlOneOf({ status: 1 }, 'status', allowed)).toThrow(/"status".*number/u);
    expect(() => sqlOneOf({ status: 'bogus' }, 'status', allowed)).toThrow(/"status".*draft, published.*"bogus"/u);
  });

  it('does not treat inherited prototype properties as SQLite columns', () => {
    expect(() => sqlString({}, 'toString')).toThrow(/Missing.*"toString"/u);
    expect(() => sqlNullableString({}, 'toString')).toThrow(/Missing.*"toString"/u);
    expect(() => sqlNumber({}, 'valueOf')).toThrow(/Missing.*"valueOf"/u);
  });
});
