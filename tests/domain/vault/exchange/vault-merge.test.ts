// Broken, an import preview counts removals wrong, a deletion from the other side drops the local content instead of
// moving it into the trash, or a replace empties the local trash.
import { describe, expect, it } from 'vitest';
import type { ChangeCounts } from '../../../../src/shared/vault/vault-types.js';
import { PURGED_FILE, purgedToJson } from '../../../../src/domain/vault/documents/purged-documents.js';
import { compareItems, planChanges, type FileChange, type FileSource, type ItemState } from '../../../../src/domain/vault/exchange/vault-merge.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

function source(files: Record<string, string>): FileSource {
  return {
    paths: () => Object.keys(files),
    has: (file) => file in files,
    read: async (file) => (file in files ? Buffer.from(files[file]!) : Promise.reject(new Error(`Missing file: ${file}`))),
  };
}

const ID = 'gone0000001';
const DOCUMENT = `documents/youtube/${ID}.md`;
const TRASHED = `.trash/youtube/${ID}.md`;
const text = (extra = '') => `---\ntype: Transcript\ncollector:\n  id: youtube:${ID}\n  collected_at: 2026-09-01T00:00:00.000Z\n${extra}---\n\n正文\n`;
const purged = (purgedAt: string) => JSON.stringify(purgedToJson([{ sourceType: 'youtube', sourceId: ID, purgedAt }]));
const OLD = '2026-10-01T00:00:00.000Z';
const NEW = '2026-10-02T00:00:00.000Z';
const NOW = '2026-10-03T00:00:00.000Z';

const shown = (change: FileChange | undefined): string => change === undefined ? 'unchanged' : change === null ? 'removed'
  : 'incoming' in change ? `from ${change.incoming}` : change.bytes.toString();

describe('planChanges', () => {
  it.each<[string, Record<string, string>, Record<string, string>, Record<string, unknown>]>([
    ['a newer deletion moves the local document into the trash with the other side\'s time',
      { [DOCUMENT]: text() }, { [PURGED_FILE]: purged(NEW) },
      { [TRASHED]: text(`  deleted_at: ${NEW}\n`), [DOCUMENT]: 'removed', [PURGED_FILE]: 'unchanged' }],
    ['a newer document replaces the trashed copy and returns to the documents',
      { [TRASHED]: text(`  deleted_at: ${OLD}\n`) }, { [DOCUMENT]: text() },
      { [DOCUMENT]: `from ${DOCUMENT}`, [TRASHED]: 'removed', [PURGED_FILE]: 'unchanged' }],
    ['a newer document lifts the local purged record',
      { [PURGED_FILE]: purged(OLD) }, { [DOCUMENT]: text() },
      { [DOCUMENT]: `from ${DOCUMENT}`, [TRASHED]: 'unchanged', [PURGED_FILE]: `${JSON.stringify(purgedToJson([]), null, 2)}\n` }],
    ['a newer deletion of a trashed document keeps it in the trash with the newer time',
      { [TRASHED]: text(`  deleted_at: ${OLD}\n`) }, { [PURGED_FILE]: purged(NEW) },
      { [TRASHED]: text(`  deleted_at: ${NEW}\n`), [DOCUMENT]: 'unchanged', [PURGED_FILE]: 'unchanged' }],
    ['a deletion of a document this Vault never had becomes a purged record, since there is no content for the trash',
      {}, { [PURGED_FILE]: purged(NEW) },
      { [TRASHED]: 'unchanged', [DOCUMENT]: 'unchanged', [PURGED_FILE]: `${JSON.stringify(purgedToJson([{ sourceType: 'youtube', sourceId: ID, purgedAt: NEW }]), null, 2)}\n` }],
    ['a document the file lacks goes to the trash at the import time under a replace',
      { [DOCUMENT]: text() }, {},
      { [TRASHED]: text(`  deleted_at: ${NOW}\n`), [DOCUMENT]: 'removed' }],
    ['a newer version overwrites the local document without a trashed copy',
      { [DOCUMENT]: text() }, { [DOCUMENT]: text('  updated_at: 2026-10-02T00:00:00.000Z\n') },
      { [DOCUMENT]: `from ${DOCUMENT}`, [TRASHED]: 'unchanged' }],
  ])('%s', async (_case, local, incoming, expected) => {
    const changes = await planChanges(PRODUCT_SOURCES, source(local), source(incoming), [`document:youtube:${ID}`], NOW);

    expect(Object.fromEntries(Object.keys(expected).map((file) => [file, shown(changes.get(file))]))).toEqual(expected);
  });

  it('writes the trashed copy before it removes the document, so a stop in between leaves the content in place', async () => {
    const changes = await planChanges(PRODUCT_SOURCES, source({ [DOCUMENT]: text() }), source({ [PURGED_FILE]: purged(NEW) }), [`document:youtube:${ID}`], NOW);
    expect([...changes.keys()]).toEqual([TRASHED, DOCUMENT]);
  });
});

const present = (digest: string, at: string): ItemState => ({ state: 'present', digest, at });
const deleted = (at: string): ItemState => ({ state: 'deleted', digest: null, at });
const counts = (documents: Partial<Record<'added' | 'updated' | 'removed', number>>, subscriptions: Partial<Record<'added' | 'updated' | 'removed', number>> = {}) => ({
  documents: { added: 0, updated: 0, removed: 0, ...documents }, subscriptions: { added: 0, updated: 0, removed: 0, ...subscriptions },
});
const EARLY = '2030-01-01T00:00:00.000Z';
const LATE = '2030-01-02T00:00:00.000Z';

interface CountRule { name: string; local: [string, ItemState][]; incoming: [string, ItemState][]; merge: ChangeCounts; replace: ChangeCounts }

describe('compareItems', () => {
  it.each<CountRule>([
    {
      name: 'a deletion record of a document this Vault never had counts as a document removal, so the person sees it will be written',
      local: [], incoming: [['document:youtube:x', deleted(LATE)]],
      merge: counts({ removed: 1 }), replace: counts({ removed: 1 }),
    },
    {
      name: 'a removal record of a subscription this Vault never had counts as a subscription removal',
      local: [], incoming: [['subscription:youtube:UCX', deleted(LATE)]],
      merge: counts({}, { removed: 1 }), replace: counts({}, { removed: 1 }),
    },
    {
      name: 'a newer deletion record of a document this Vault also deleted counts as a removal',
      local: [['document:youtube:x', deleted(EARLY)]], incoming: [['document:youtube:x', deleted(LATE)]],
      merge: counts({ removed: 1 }), replace: counts({ removed: 1 }),
    },
    {
      name: 'records add to real deletions in one removal figure',
      local: [['document:youtube:a', present('a', EARLY)]],
      incoming: [['document:youtube:a', deleted(LATE)], ['document:youtube:x', deleted(LATE)]],
      merge: counts({ removed: 2 }), replace: counts({ removed: 2 }),
    },
    {
      name: 'replacing with a records-only Vault counts each record as a removal, since replace writes the records too',
      local: [['document:youtube:a', present('a', EARLY)]],
      incoming: [['document:youtube:x', deleted(LATE)], ['document:youtube:y', deleted(LATE)], ['subscription:youtube:UCX', deleted(LATE)]],
      merge: counts({ removed: 2 }, { removed: 1 }), replace: counts({ removed: 3 }, { removed: 1 }),
    },
    {
      name: 'identical Vaults have nothing to count',
      local: [['document:youtube:a', present('a', EARLY)], ['document:youtube:x', deleted(EARLY)]],
      incoming: [['document:youtube:a', present('a', EARLY)], ['document:youtube:x', deleted(EARLY)]],
      merge: counts({}), replace: counts({}),
    },
  ])(
    '$name', ({ local, incoming, merge, replace }) => {
      const comparison = compareItems(new Map(local), new Map(incoming));

      expect(comparison.merge).toEqual(merge);
      expect(comparison.replace).toEqual(replace);
    },
  );

  it('finds no difference in a document only this Vault deleted, so a replace keeps the local trash and purged records', () => {
    const comparison = compareItems(new Map([['document:youtube:x', deleted(EARLY)]]), new Map());

    expect(comparison.replaceKeys).toEqual([]);
    expect(comparison.mergeKeys).toEqual([]);
  });
});
