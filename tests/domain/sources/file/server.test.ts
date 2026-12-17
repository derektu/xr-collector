// Broken, malformed file frontmatter silently passes invalid metadata or fails to serialize valid imported file details.
import { describe, expect, it } from 'vitest';
import { fileDefinition } from '../../../../src/domain/sources/file/server.js';

describe('file frontmatter codec', () => {
  it('writes empty frontmatter for null details and snake_case fields for valid file details', () => {
    expect(fileDefinition.frontmatter.write(null)).toEqual({});
    expect(fileDefinition.frontmatter.write({
      fileName: '2026_展望.pdf',
      originalFormat: 'pdf',
      sizeBytes: 4096,
    })).toEqual({
      file: {
        file_name: '2026_展望.pdf',
        original_format: 'pdf',
        size_bytes: 4096,
      },
    });
  });

  it('rejects writing invalid non-null file details', () => {
    expect(() => fileDefinition.frontmatter.write({ fileName: 'a.pdf', originalFormat: 'pdf', sizeBytes: -5 }))
      .toThrow(/Invalid file document metadata/u);
  });

  it('reads absent, null, or inherited-only file block as null and parses valid snake_case file frontmatter', () => {
    expect(fileDefinition.frontmatter.read({})).toBeNull();
    expect(fileDefinition.frontmatter.read({ file: null })).toBeNull();
    expect(fileDefinition.frontmatter.read(
      Object.create({ file: { file_name: 'brief.md', original_format: 'md', size_bytes: 10 } }) as Record<string, unknown>,
    )).toBeNull();
    expect(fileDefinition.frontmatter.read({
      file: { file_name: 'brief.md', original_format: 'md', size_bytes: 0 },
    })).toEqual({
      fileName: 'brief.md',
      originalFormat: 'md',
      sizeBytes: 0,
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['non-object file block', { file: 'brief.md' }],
    ['array file block', { file: ['brief.md', 'md', 10] }],
    ['inherited file fields', { file: Object.create({ file_name: 'brief.md', original_format: 'md', size_bytes: 10 }) }],
    ['invalid file field rejected by fileDetails', { file: { file_name: 'brief.md', original_format: 'md', size_bytes: -1 } }],
  ])('throws when reading malformed file frontmatter: %s', (_case, collector) => {
    expect(() => fileDefinition.frontmatter.read(collector)).toThrow(/Invalid file document metadata/u);
  });
});
