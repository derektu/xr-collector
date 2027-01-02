// Broken, POST /api/posts stores a malformed post, echoes what was sent in an error, overwrites a document that
// exists, cannot collect a deleted post again, or answers before the document can be read.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { providedPostCapturer } from '../../../../src/domain/sources/provided-post.js';
import { socialEntries } from '../../../../src/domain/sources/social/server.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { PluginRuntime } from '../../../../src/shared/sources/source-contract.js';
import { createTestHttpApp, serviceStub } from '../../../support/api-routes.js';
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const SENT = 'sent-value';
const post = {
  platform: 'threads', id: 'DEaBc_-1234', url: 'https://www.threads.com/@river/post/DEaBc_-1234', author: { name: '河川日誌', handle: '@river' },
  publishedAt: '2026-12-20T11:00:00+08:00', title: null, parts: [{ text: '水位 *上升*' }], quote: null, replyTo: null, complete: true,
};

async function app(index: () => Promise<void> = async () => undefined) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-posts-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const vault = memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES));
  cleanups.push(() => vault.close());
  const documents = new DocumentService(vault, { index, remove: async () => undefined }, {
    log: recordingLog(), recordEvent: () => undefined, noteChange: () => undefined,
  });
  const plugins = Object.values(socialEntries).map((entry) => entry.create(serviceStub<PluginRuntime>()));
  const http = await createTestHttpApp({ vault: { documents, providedPost: providedPostCapturer(plugins) } });
  cleanups.push(() => http.close());
  const send = (payload: object) => http.inject({ method: 'POST', url: '/api/posts', payload });
  const read = (id: string) => http.inject(`/api/documents/${encodeURIComponent(id)}`);
  return { root, http, send, read };
}

describe('POST /api/posts', () => {
  it('saves a readable document, keeps it when the post is sent again, and collects it again after deletion', async () => {
    const { http, send, read } = await app();
    const created = await send({ ...post, status: 'draft' });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      outcome: 'created', indexed: true,
      document: {
        id: 'threads:DEaBc_-1234', type: 'Post', sourceType: 'threads', sourceUrl: post.url, title: '水位 *上升*', publisher: { id: 'river', name: '河川日誌' },
        publishedAt: '2026-12-20T03:00:00.000Z', status: 'draft', contentExtent: 'full', bodyMarkdown: '水位 \\*上升\\*',
      },
    });
    const { document } = created.json();
    expect((await read(document.id)).json()).toEqual({ document });

    const again = await send({ ...post, parts: [{ text: '別的內容' }], status: 'published' });
    expect(again.json()).toEqual({ outcome: 'existing', document, indexed: true });

    await http.inject({ method: 'DELETE', url: `/api/documents/${encodeURIComponent(document.id)}` });
    const recollected = await send({ ...post, parts: [{ text: '只讀到開頭' }], complete: false });
    expect(recollected.json()).toMatchObject({ outcome: 'created', document: { status: 'published' } });
    expect((await read(document.id)).json().document).toMatchObject({ bodyMarkdown: '只讀到開頭', contentExtent: 'partial' });
  });

  it('keeps the document and says so when only the search update failed', async () => {
    const { send, read } = await app(async () => { throw new Error('index unavailable'); });
    const created = (await send(post)).json();
    expect(created).toMatchObject({ outcome: 'created', indexed: false, indexMessage: expect.any(String) });
    expect((await read(created.document.id)).statusCode).toBe(200);
  });

  it('refuses a wrong or missing field by its name alone and stores nothing', async () => {
    const { root, send } = await app();
    const part = (fields: object) => ({ parts: [{ text: '好' }, { text: '', ...fields }] });
    const cases: Array<[object, string]> = [
      ...Object.keys(post).map((field): [object, string] => [{ [field]: undefined }, field]),
      [{ platform: SENT }, 'platform'], [{ platform: 'web' }, 'platform'], [{ id: `${SENT}/..` }, 'id'],
      [{ url: `ftp://www.threads.com/${SENT}` }, 'url'], [{ url: `https://example.com/${SENT}` }, 'url'],
      [{ author: SENT }, 'author'], [{ author: { name: ' ', handle: null } }, 'author.name'], [{ author: { name: '河' } }, 'author.handle'],
      [{ author: { name: '河', handle: `${SENT} x` } }, 'author.handle'],
      [{ publishedAt: SENT }, 'publishedAt'], [{ publishedAt: '2026-12-20' }, 'publishedAt'], [{ title: 5 }, 'title'], [{ status: SENT }, 'status'], [{ complete: SENT }, 'complete'],
      [{ parts: [] }, 'parts'], [{ parts: [], quote: { author: '山友', url: null, text: ' ' } }, 'parts'], [{ parts: [{ text: ' \n' }] }, 'parts'], [{ parts: [SENT] }, 'parts[0]'], [{ replyTo: `javascript:${SENT}` }, 'replyTo'],
      [part({ text: 1 }), 'parts[1].text'], [part({ images: SENT }), 'parts[1].images'], [part({ images: [`data:${SENT}`] }), 'parts[1].images[0]'],
      [part({ videos: [null] }), 'parts[1].videos[0]'], [part({ links: [{ url: SENT, title: null }] }), 'parts[1].links[0].url'],
      [part({ links: [{ url: 'https://example.com' }] }), 'parts[1].links[0].title'],
      [{ quote: SENT }, 'quote'], [{ quote: { text: '原文', author: null, url: SENT } }, 'quote.url'], [{ quote: { author: null, url: null } }, 'quote.text'],
    ];
    for (const [fields, field] of cases) {
      const response = await send({ ...post, ...fields });
      const { code, message } = response.json().error;
      expect([response.statusCode, code, message.split(' ')[0]], JSON.stringify(fields)).toEqual([400, 'invalid_request', field]);
      expect(message).not.toContain(SENT);
    }
    expect(await readdir(root)).toEqual([]);
  });

  it('accepts a share that shows only the address of the quoted post', async () => {
    const { send } = await app();
    const quote = { author: null, url: 'https://www.threads.com/@hill/post/DEaBc_-9999', text: '' };
    expect((await send({ ...post, parts: [{ text: '' }], quote })).json()).toMatchObject({ outcome: 'created', document: { bodyMarkdown: `> 引用的貼文 · [原貼文](${quote.url})` } });
  });

  it('accepts a long article over the default request limit', async () => {
    const { send } = await app();
    const text = '長'.repeat(50_000);
    expect((await send({ ...post, title: '長文章', parts: [{ text }] })).json()).toMatchObject({ outcome: 'created', document: { title: '長文章', bodyMarkdown: text } });
  });
});
