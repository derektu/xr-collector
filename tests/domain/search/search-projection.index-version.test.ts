// Broken, an upgrade reuses a search index that opencc-js or the COCT lexicon would now build differently.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { SEARCH_INDEX_VERSION } from '../../../src/domain/search/search-projection.js';
import { bundledLexicon } from '../../support/search.js';

it('pins index version 1 to opencc-js 1.4.2 and this COCT lexicon (once released, changing either requires raising the index version)', async () => {
  expect({
    indexVersion: SEARCH_INDEX_VERSION,
    opencc: packageJson.dependencies['opencc-js'],
    lexiconSha256: createHash('sha256').update(await readFile(bundledLexicon)).digest('hex'),
  }).toEqual({
    indexVersion: 1,
    opencc: '1.4.2',
    lexiconSha256: '4b2d026eaa353ffde900f36049e72f1fa6902fbf25b14dbcb0b675d541e01264',
  });
});
