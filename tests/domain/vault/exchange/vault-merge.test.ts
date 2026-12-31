// Broken, an import preview counts changes or local-newer items wrong, ignores timestamp ties, hashes
// collection timestamps into document identity, drops local content instead of moving it into the trash,
// or empties the local trash on replace.
import { describe, expect, it } from 'vitest';
import type { ChangeCounts } from '../../../../src/shared/vault/vault-types.js';
import { PURGED_FILE, purgedToJson } from '../../../../src/domain/vault/documents/purged-documents.js';
import { compareItems, itemStates, planChanges, type FileChange, type FileSource, type ItemState } from '../../../../src/domain/vault/exchange/vault-merge.js';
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
const LATER = '2030-01-03T00:00:00.000Z';

interface CountRule {
  name: string;
  local: [string, ItemState][];
  incoming: [string, ItemState][];
  merge: ChangeCounts;
  replace: ChangeCounts;
  localNewer: number;
  mergeKeys: string[];
  replaceKeys: string[];
}

describe('compareItems', () => {
  it.each<CountRule>([
    {
      name: 'a deletion record of a document this Vault never had counts as a document removal, so the person sees it will be written',
      local: [], incoming: [['document:youtube:x', deleted(LATE)]],
      merge: counts({ removed: 1 }), replace: counts({ removed: 1 }), localNewer: 0,
      mergeKeys: ['document:youtube:x'], replaceKeys: ['document:youtube:x'],
    },
    {
      name: 'a removal record of a subscription this Vault never had counts as a subscription removal',
      local: [], incoming: [['subscription:youtube:UCX', deleted(LATE)]],
      merge: counts({}, { removed: 1 }), replace: counts({}, { removed: 1 }), localNewer: 0,
      mergeKeys: ['subscription:youtube:UCX'], replaceKeys: ['subscription:youtube:UCX'],
    },
    {
      name: 'a newer deletion record of a document this Vault also deleted counts as a removal',
      local: [['document:youtube:x', deleted(EARLY)]], incoming: [['document:youtube:x', deleted(LATE)]],
      merge: counts({ removed: 1 }), replace: counts({ removed: 1 }), localNewer: 0,
      mergeKeys: ['document:youtube:x'], replaceKeys: ['document:youtube:x'],
    },
    {
      name: 'records add to real deletions in one removal figure',
      local: [['document:youtube:a', present('a', EARLY)]],
      incoming: [['document:youtube:a', deleted(LATE)], ['document:youtube:x', deleted(LATE)]],
      merge: counts({ removed: 2 }), replace: counts({ removed: 2 }), localNewer: 0,
      mergeKeys: ['document:youtube:a', 'document:youtube:x'], replaceKeys: ['document:youtube:a', 'document:youtube:x'],
    },
    {
      name: 'replacing with a records-only Vault counts each record as a removal, since replace writes the records too',
      local: [['document:youtube:a', present('a', EARLY)]],
      incoming: [['document:youtube:x', deleted(LATE)], ['document:youtube:y', deleted(LATE)], ['subscription:youtube:UCX', deleted(LATE)]],
      merge: counts({ removed: 2 }, { removed: 1 }), replace: counts({ removed: 3 }, { removed: 1 }), localNewer: 1,
      mergeKeys: ['document:youtube:x', 'document:youtube:y', 'subscription:youtube:UCX'],
      replaceKeys: ['document:youtube:a', 'document:youtube:x', 'document:youtube:y', 'subscription:youtube:UCX'],
    },
    {
      name: 'identical Vaults have nothing to count',
      local: [['document:youtube:a', present('a', EARLY)], ['document:youtube:x', deleted(EARLY)]],
      incoming: [['document:youtube:a', present('a', EARLY)], ['document:youtube:x', deleted(EARLY)]],
      merge: counts({}), replace: counts({}), localNewer: 0,
      mergeKeys: [], replaceKeys: [],
    },
    {
      name: 'keeps a local-only addition as localNewer in merge while taking an incoming deletion, and removes both in replace',
      local: [['document:youtube:d2', present('d2', EARLY)], ['document:youtube:d5', present('d5', EARLY)]],
      incoming: [['document:youtube:d2', deleted(LATE)]],
      merge: counts({ removed: 1 }), replace: counts({ removed: 2 }), localNewer: 1,
      mergeKeys: ['document:youtube:d2'], replaceKeys: ['document:youtube:d2', 'document:youtube:d5'],
    },
    {
      name: 'the newer of two document edits wins in both directions',
      local: [['document:youtube:d1', present('a1', EARLY)], ['document:youtube:d3', present('a3', LATER)]],
      incoming: [['document:youtube:d1', present('b1', LATE)], ['document:youtube:d3', present('b3', LATE)]],
      merge: counts({ updated: 1 }), replace: counts({ updated: 2 }), localNewer: 1,
      mergeKeys: ['document:youtube:d1'], replaceKeys: ['document:youtube:d1', 'document:youtube:d3'],
    },
    {
      name: 'the newer of a deletion and an edit wins in both directions',
      local: [
        ['document:youtube:d1', present('a1', LATE)],
        ['document:youtube:d2', deleted(LATE)],
        ['document:youtube:d3', present('a3', EARLY)],
        ['document:youtube:d4', deleted(EARLY)],
      ],
      incoming: [
        ['document:youtube:d1', deleted(EARLY)],
        ['document:youtube:d2', present('b2', EARLY)],
        ['document:youtube:d3', deleted(LATE)],
        ['document:youtube:d4', present('b4', LATE)],
      ],
      merge: counts({ added: 1, removed: 1 }), replace: counts({ added: 2, removed: 2 }), localNewer: 2,
      mergeKeys: ['document:youtube:d3', 'document:youtube:d4'],
      replaceKeys: ['document:youtube:d1', 'document:youtube:d2', 'document:youtube:d3', 'document:youtube:d4'],
    },
    {
      name: 'the newer of two deletion records is selected in merge while replace counts both records it writes',
      local: [['document:youtube:d1', deleted(EARLY)], ['document:youtube:d3', deleted(LATE)]],
      incoming: [['document:youtube:d1', deleted(LATE)], ['document:youtube:d3', deleted(EARLY)]],
      merge: counts({ removed: 1 }), replace: counts({ removed: 2 }), localNewer: 0,
      mergeKeys: ['document:youtube:d1'], replaceKeys: ['document:youtube:d1', 'document:youtube:d3'],
    },
    {
      name: 'changes with identical timestamps keep the local state in merge and count as localNewer across edits, deletions and subscriptions',
      local: [
        ['document:youtube:d1', present('a1', LATE)],
        ['document:youtube:d3', present('a3', LATE)],
        ['subscription:youtube:UC1', present('sa', LATE)],
      ],
      incoming: [
        ['document:youtube:d1', present('b1', LATE)],
        ['document:youtube:d3', deleted(LATE)],
        ['subscription:youtube:UC1', present('sb', LATE)],
      ],
      merge: counts({}), replace: counts({ updated: 1, removed: 1 }, { updated: 1 }), localNewer: 3,
      mergeKeys: [], replaceKeys: ['document:youtube:d1', 'document:youtube:d3', 'subscription:youtube:UC1'],
    },
  ])(
    '$name', ({ local, incoming, merge, replace, localNewer, mergeKeys, replaceKeys }) => {
      const comparison = compareItems(new Map(local), new Map(incoming));

      expect(comparison.merge).toEqual(merge);
      expect(comparison.replace).toEqual(replace);
      expect(comparison.localNewer).toBe(localNewer);
      expect(comparison.mergeKeys).toEqual(mergeKeys);
      expect(comparison.replaceKeys).toEqual(replaceKeys);
    },
  );

  it('finds no difference in a document only this Vault deleted, so a replace keeps the local trash and purged records', () => {
    const comparison = compareItems(new Map([['document:youtube:x', deleted(EARLY)]]), new Map());

    expect(comparison.replaceKeys).toEqual([]);
    expect(comparison.mergeKeys).toEqual([]);
  });
});

describe('itemStates', () => {
  it('ignores collected_at and updated_at when digesting a document so re-collecting or re-stamping the same content creates no diff', async () => {
    const docAt = (collectedAt: string, updatedAt?: string, body = '正文') =>
      `---\ntype: Transcript\ncollector:\n  id: youtube:${ID}\n  collected_at: ${collectedAt}\n${updatedAt ? `  updated_at: ${updatedAt}\n` : ''}---\n\n${body}\n`;
    const local = await itemStates(PRODUCT_SOURCES, source({ [DOCUMENT]: docAt(OLD) }));
    const recollected = await itemStates(PRODUCT_SOURCES, source({ [DOCUMENT]: docAt(NEW) }));
    const restamped = await itemStates(PRODUCT_SOURCES, source({ [DOCUMENT]: docAt(OLD, NOW) }));
    const edited = await itemStates(PRODUCT_SOURCES, source({ [DOCUMENT]: docAt(NEW, NOW, '改過的正文') }));

    const digest = local.get(`document:youtube:${ID}`)!.digest;
    expect(local.get(`document:youtube:${ID}`)).toEqual({ state: 'present', digest, at: OLD });
    expect(recollected.get(`document:youtube:${ID}`)).toEqual({ state: 'present', digest, at: NEW });
    expect(restamped.get(`document:youtube:${ID}`)).toEqual({ state: 'present', digest, at: NOW });
    expect(edited.get(`document:youtube:${ID}`)!.digest).not.toBe(digest);
    expect(compareItems(local, recollected)).toEqual({
      mergeKeys: [], replaceKeys: [], merge: counts({}), replace: counts({}), localNewer: 0,
    });
    expect(compareItems(local, restamped)).toEqual({
      mergeKeys: [], replaceKeys: [], merge: counts({}), replace: counts({}), localNewer: 0,
    });
  });
});
