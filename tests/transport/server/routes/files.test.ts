// Broken, POST /api/files fails to enforce 413/415 media-type boundaries, accepts path-traversal or invalid
// file names, skips empty/unsupported-extension 422 guards, drops extraction warnings, or leaks tmpdir scratch folders on abort.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import type { NewDocument } from '../../../../src/shared/documents/document-vault.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { createTestHttpApp, serviceStub, startTestServer } from '../../../support/api-routes.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { eventually } from '../../../support/wait.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const stubNewFile = (fileName: string, sizeBytes: number): NewDocument => ({
  sourceType: 'file',
  key: 'aaaaaaaaaaaaaaaa',
  sourceUrl: null,
  title: path.parse(fileName).name,
  publisher: null,
  publishedAt: null,
  contentExtent: 'full',
  details: { fileName, originalFormat: 'txt', sizeBytes },
  bodyMarkdown: '擷取後的內容。',
});

const stubSavedFile = (fileName: string, status: 'draft' | 'published'): SavedDocument => ({
  id: 'file:aaaaaaaaaaaaaaaa',
  type: 'File',
  sourceType: 'file',
  sourceId: 'aaaaaaaaaaaaaaaa',
  sourceUrl: null,
  title: path.parse(fileName).name,
  publisher: null,
  publishedAt: null,
  collectedAt: '2026-10-15T00:00:00.000Z',
  updatedAt: '2026-10-15T00:00:00.000Z',
  revision: 'rev-1',
  status,
  contentExtent: 'full',
  details: { fileName, originalFormat: 'txt', sizeBytes: 12 },
  bodyMarkdown: '擷取後的內容。',
});

describe('POST /api/files', () => {
  it('sanitizes POSIX and Windows path-traversal file names, forwards warnings on created saves, and cleans up scratch dirs', async () => {
    const seenScratchDirs: string[] = [];
    const seenPayloads: Array<{ fileName: string; bytes: string; sizeBytes: number }> = [];
    const capture = vi.fn(async (input: { fileName: string; filePath: string; sizeBytes: number }) => {
      seenScratchDirs.push(path.dirname(input.filePath));
      seenPayloads.push({
        fileName: input.fileName,
        bytes: await readFile(input.filePath, 'utf8'),
        sizeBytes: input.sizeBytes,
      });
      return {
        document: stubNewFile(input.fileName, input.sizeBytes),
        warnings: input.fileName === 'warn.csv' ? ['decoded_as_big5'] : [],
      };
    });
    const saveProvided = vi.fn(async (doc: NewDocument, status: 'draft' | 'published' = 'published') => {
      const fileName = (doc.details as { fileName: string }).fileName;
      if (fileName === 'existing.txt') {
        return { outcome: 'existing' as const, document: stubSavedFile(fileName, status), indexed: true as const };
      }
      return { outcome: 'created' as const, document: stubSavedFile(fileName, status), indexed: true as const };
    });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: {
        documents: serviceStub<DocumentService>({ saveProvided }),
        providedFile: { capture, close: async () => undefined },
      },
    });
    cleanups.push(() => app.close());

    const posix = await app.inject({
      method: 'POST',
      url: `/api/files?fileName=${encodeURIComponent('../../evil.txt')}&status=draft`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('posix payload', 'utf8'),
    });
    expect(posix.statusCode).toBe(200);
    expect(posix.json()).toMatchObject({ outcome: 'created', document: { title: 'evil', status: 'draft', details: { fileName: 'evil.txt' } } });
    expect(posix.json()).not.toHaveProperty('warnings');

    const windows = await app.inject({
      method: 'POST',
      url: `/api/files?fileName=${encodeURIComponent('..\\..\\evil.txt')}`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('windows payload', 'utf8'),
    });
    expect(windows.statusCode).toBe(200);
    expect(windows.json()).toMatchObject({ outcome: 'created', document: { title: 'evil', status: 'published', details: { fileName: 'evil.txt' } } });

    const withWarnings = await app.inject({
      method: 'POST',
      url: '/api/files?fileName=warn.csv',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('a,b\n1,2\n', 'utf8'),
    });
    expect(withWarnings.statusCode).toBe(200);
    expect(withWarnings.json()).toMatchObject({ outcome: 'created', warnings: ['decoded_as_big5'] });
    expect(saveProvided).toHaveBeenLastCalledWith(expect.anything(), 'published', { detail: 'decoded_as_big5' });

    const existing = await app.inject({
      method: 'POST',
      url: '/api/files?fileName=existing.txt',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('dup', 'utf8'),
    });
    expect(existing.statusCode).toBe(200);
    expect(existing.json()).toMatchObject({ outcome: 'existing' });
    expect(existing.json()).not.toHaveProperty('warnings');

    expect(seenPayloads.slice(0, 2)).toEqual([
      { fileName: 'evil.txt', bytes: 'posix payload', sizeBytes: 13 },
      { fileName: 'evil.txt', bytes: 'windows payload', sizeBytes: 15 },
    ]);
    for (const dir of seenScratchDirs) expect(existsSync(dir)).toBe(false);
  });

  it('isolates 415 media types bidirectionally and validates 400 file names and 422 empty or unsupported files', async () => {
    const capture = vi.fn(async () => { throw new Error('must not be called'); });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { providedFile: { capture, close: async () => undefined } },
    });
    cleanups.push(() => app.close());

    const jsonOnFiles = await app.inject({
      method: 'POST',
      url: '/api/files?fileName=secret.txt',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/etc/passwd' }),
    });
    expect(jsonOnFiles.statusCode).toBe(415);

    const binaryOnOther = await app.inject({
      method: 'POST',
      url: '/api/vault/import/preview',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('PK'),
    });
    expect(binaryOnOther.statusCode).toBe(415);

    const body = Buffer.from('non-empty content', 'utf8');
    for (const query of ['', '?fileName=', '?fileName=%20%20', '?fileName=.', '?fileName=..']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/files${query}`,
        headers: { 'content-type': 'application/octet-stream' },
        payload: body,
      });
      expect([response.statusCode, response.json().error.code], query || '(missing)').toEqual([400, 'invalid_request']);
    }

    const empty = await app.inject({
      method: 'POST',
      url: '/api/files?fileName=empty.txt',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(0),
    });
    expect([empty.statusCode, empty.json().error.code]).toEqual([422, 'no_extractable_text']);

    const unsupported = await app.inject({
      method: 'POST',
      url: '/api/files?fileName=doc.odt',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('not supported', 'utf8'),
    });
    expect([unsupported.statusCode, unsupported.json().error.code]).toEqual([422, 'unsupported_format']);

    expect(capture).not.toHaveBeenCalled();
  });

  it('enforces the 50 MB bodyLimit with 413 file_too_large', async () => {
    const server = await startTestServer({
      port: 0,
      vault: {
        providedFile: { capture: async () => { throw new Error('must not be called'); }, close: async () => undefined },
      },
    });
    cleanups.push(() => server.close());

    const overLimit = await new Promise<{ status: number; body: { error: { code: string } } }>((resolve, reject) => {
      const target = new URL(`${server.url}/api/files?fileName=huge.txt`);
      const req = http.request({
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(52 * 1024 * 1024),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error: { code: string } },
          });
        });
      });
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EPIPE' || error.code === 'ECONNRESET') return;
        reject(error);
      });
      req.write(Buffer.alloc(64 * 1024, 0x41));
    });
    expect(overLimit.status).toBe(413);
    expect(overLimit.body.error.code).toBe('file_too_large');
  });

  it('removes the xr-file-upload scratch directory in tmpdir when the client aborts mid-extraction', async () => {
    let captureStarted!: (filePath: string) => void;
    const started = new Promise<string>((resolve) => { captureStarted = resolve; });
    let captureAborted!: () => void;
    const aborted = new Promise<void>((resolve) => { captureAborted = resolve; });

    const server = await startTestServer({
      port: 0,
      vault: {
        providedFile: {
          capture: async (input, signal) => {
            captureStarted(input.filePath);
            return await new Promise((_, reject) => {
              const onAbort = () => {
                captureAborted();
                reject(new CollectorError('aborted', '已取消。'));
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener('abort', onAbort, { once: true });
            });
          },
          close: async () => undefined,
        },
      },
    });
    cleanups.push(() => server.close());

    const target = new URL(`${server.url}/api/files?fileName=slow.txt`);
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    req.on('error', () => undefined);
    req.end(Buffer.from('in-flight content', 'utf8'));

    const tempFilePath = await started;
    const scratchDir = path.dirname(tempFilePath);
    expect(path.dirname(scratchDir)).toBe(tmpdir());
    expect(path.basename(scratchDir)).toMatch(/^xr-file-upload-/u);
    expect(existsSync(scratchDir)).toBe(true);

    req.destroy();
    await aborted;
    await eventually(() => {
      expect(existsSync(scratchDir)).toBe(false);
    });
  });
});
