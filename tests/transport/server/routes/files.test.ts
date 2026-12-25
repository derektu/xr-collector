// Broken, local file uploads fail to save or deduplicate, overwrite user edits, bypass Agent auth,
// accept invalid or path-traversal file names or empty uploads, leak scratch directories on abort,
// or let non-file routes accept raw binary bodies.
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import yazl from 'yazl';
import { UnavailableTranscriptSearch } from '../../../../src/domain/search/managed-transcript-search.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { startCollectorServer, type CollectorServer } from '../../../../src/transport/server/collector-server.js';
import { startTestServer } from '../../../support/api-routes.js';
import { UNUSED_EXTENSION } from '../../../support/extension.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { bundledLexicon } from '../../../support/search.js';
import { eventually } from '../../../support/wait.js';
import { productPlugins } from '../../../support/youtube-sources.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function zipFiles(entries: ReadonlyArray<[string, string]>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const [name, content] of entries) {
      zip.addBuffer(Buffer.from(content, 'utf8'), name);
    }
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    zip.end();
  });
}

function makeMinimalXlsx(sheetTitle: string, cellValue: string): Promise<Buffer> {
  return zipFiles([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetTitle}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${cellValue}</t></is></c></row></sheetData></worksheet>`],
  ]);
}

function makeMinimalPptx(slideText: string): Promise<Buffer> {
  return zipFiles([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'],
    ['ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'],
    ['ppt/_rels/presentation.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'],
    ['ppt/slides/slide1.xml', `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:t>${slideText}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`],
  ]);
}

async function startRuntime(withRealSearch = false): Promise<{ root: string; server: CollectorServer; agentUrl: string; agentToken: string; extensionToken: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-files-route-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const server = await startCollectorServer({
    profilePath: path.join(root, 'profile'),
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    explicitVaultPath: path.join(root, 'vault'),
    workspace: {
      plugins: productPlugins(),
      searchLexicon: withRealSearch ? bundledLexicon : 'unused',
      searchData: path.join(root, 'search'),
      catalogData: path.join(root, 'catalog'),
      exportFolder: path.join(root, 'exports'),
      backupFolder: path.join(root, 'backups'),
      ...(withRealSearch
        ? {}
        : {
          createSearch: async () => ({
            search: new UnavailableTranscriptSearch('test'),
            ready: async () => undefined,
            close: async () => undefined,
          }),
        }),
    },
    agentSettingsFile: path.join(root, 'agent-settings.json'),
    skillPath: path.resolve('skills/xr-collector-agent'),
    agentPort: 0,
    ...UNUSED_EXTENSION,
    uiPort: 0,
  });
  cleanups.push(() => server.close());
  const connection = await (await fetch(`${server.listeners.ui.url}/api/device/agent/connection`)).json() as { connection: { url: string; token: string } };
  const extConn = await (await fetch(`${server.listeners.ui.url}/api/device/extension/connection`)).json() as { connection: { token: string } };
  return { root, server, agentUrl: connection.connection.url, agentToken: connection.connection.token, extensionToken: extConn.connection.token };
}

describe('POST /api/files', () => {
  it('saves uploaded files with file metadata, deduplicates by content hash without overwriting edits, and treats modified content as a new document', async () => {
    const { server } = await startRuntime();
    const uiUrl = server.listeners.ui.url;
    const rawText = '# 2026 半導體展望\n\n第一段研究內容。';

    const first = await fetch(`${uiUrl}/api/files?fileName=${encodeURIComponent('2026_展望.md')}&status=draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: rawText,
    });
    expect(first.status).toBe(200);
    const created = await first.json() as { outcome: string; indexed: boolean; indexMessage?: string; document: { id: string; type: string; sourceType: string; title: string; status: string; sourceUrl: null; publisher: null; updatedAt: string; revision: string; details: { fileName: string; originalFormat: string; sizeBytes: number } } };
    expect(created.outcome).toBe('created');
    expect(created.indexed).toBe(false);
    expect(created.indexMessage).toEqual(expect.any(String));
    expect(created.document).toMatchObject({
      type: 'File',
      sourceType: 'file',
      title: '2026_展望',
      status: 'draft',
      sourceUrl: null,
      publisher: null,
      details: { fileName: '2026_展望.md', originalFormat: 'md', sizeBytes: Buffer.byteLength(rawText, 'utf8') },
    });
    expect(created.document).not.toHaveProperty('file');

    const edited = await fetch(`${uiUrl}/api/documents/${encodeURIComponent(created.document.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '使用者已修改的標題', revision: created.document.revision }),
    });
    expect(edited.status).toBe(200);

    const duplicate = await fetch(`${uiUrl}/api/files?fileName=${encodeURIComponent('改了檔名.md')}&status=published`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: rawText,
    });
    expect(duplicate.status).toBe(200);
    const dupBody = await duplicate.json() as { outcome: string; document: { id: string; title: string; status: string } };
    expect(dupBody.outcome).toBe('existing');
    expect(dupBody.document.id).toBe(created.document.id);
    expect(dupBody.document.title).toBe('使用者已修改的標題');
    expect(dupBody.document.status).toBe('draft');

    const changed = await fetch(`${uiUrl}/api/files?fileName=${encodeURIComponent('2026_展望.md')}&status=published`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: `${rawText}\n\n新增第二段。`,
    });
    expect(changed.status).toBe(200);
    const changedBody = await changed.json() as { outcome: string; document: { id: string } };
    expect(changedBody.outcome).toBe('created');
    expect(changedBody.document.id).not.toBe(created.document.id);

    const diskPath = path.join(server.status().vaultPath!, 'documents', 'file', `${created.document.id.slice('file:'.length)}.md`);
    const diskText = await readFile(diskPath, 'utf8');
    expect(diskText).toContain('type: File');
    expect(diskText).toContain('file_name: 2026_展望.md');
  });

  it('accepts octet-stream uploads from an authorized Agent, refuses unauthorized/Extension callers and JSON path bodies, and enforces bodyLimit with 413 file_too_large', async () => {
    const { root, agentUrl, agentToken, extensionToken } = await startRuntime();
    const localFile = path.join(root, 'secret-local.txt');
    await writeFile(localFile, '絕不可由本機路徑讀取的檔案內容。', 'utf8');
    const payload = Buffer.from('法說會重點紀錄：毛利率維持高檔。', 'utf8');

    const unauth = await fetch(`${agentUrl}/api/files?fileName=memo.txt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    expect(unauth.status).toBe(401);

    const extRefused = await fetch(`${agentUrl}/api/files?fileName=memo.txt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${extensionToken}` },
      body: payload,
    });
    expect(extRefused.status).toBe(401);

    const jsonPathRefused = await fetch(`${agentUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ path: localFile, status: 'published' }),
    });
    expect(jsonPathRefused.status).toBe(415);

    const listAfterRefusal = await (await fetch(`${agentUrl}/api/documents?sourceType=file`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    })).json() as { total: number };
    expect(listAfterRefusal.total).toBe(0);

    const ok = await fetch(`${agentUrl}/api/files?fileName=memo.txt&status=published`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${agentToken}` },
      body: payload,
    });
    expect(ok.status).toBe(200);
    const okBody = await ok.json() as { outcome: string; document: { title: string; collectedAt: string; details: { originalFormat: string } } };
    expect(okBody).toMatchObject({ outcome: 'created', document: { title: 'memo', details: { originalFormat: 'txt' } } });
    expect(okBody.document).not.toHaveProperty('file');
    expect(Number.isNaN(Date.parse(okBody.document.collectedAt))).toBe(false);

    const unsupported = await fetch(`${agentUrl}/api/files?fileName=doc.odt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${agentToken}` },
      body: Buffer.from('not supported'),
    });
    expect(unsupported.status).toBe(422);
    expect((await unsupported.json() as { error: { code: string } }).error.code).toBe('unsupported_format');

    const overLimit = await new Promise<{ status: number; body: { error: { code: string } } }>((resolve, reject) => {
      const target = new URL(`${agentUrl}/api/files?fileName=huge.txt`);
      const req = http.request({
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(52 * 1024 * 1024),
          Authorization: `Bearer ${agentToken}`,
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

    const otherRouteBinary = await fetch(`${agentUrl}/api/vault/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${agentToken}` },
      body: Buffer.from('PK'),
    });
    expect(otherRouteBinary.status).toBe(415);
  });

  it('indexes uploaded xlsx, pptx, UTF-16 txt, and md files for full-text search with collectedAt metadata', async () => {
    const { server } = await startRuntime(true);
    const uiUrl = server.listeners.ui.url;
    const xlsxBytes = await makeMinimalXlsx('Q4營收', '晶圓代工產能滿載指標XLSX');
    const pptxBytes = await makeMinimalPptx('高效能伺服器法說簡報PPTX');
    const utf16Txt = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('雙位元組編碼紀要UTF16TXT', 'utf16le')]);
    const mdBytes = Buffer.from('# 研究備忘\n\n先進封裝資本支出藍圖MDFILE', 'utf8');

    const uploads: Array<{ fileName: string; body: Buffer; token: string }> = [
      { fileName: 'financials.xlsx', body: xlsxBytes, token: '晶圓代工產能滿載指標XLSX' },
      { fileName: 'briefing.pptx', body: pptxBytes, token: '高效能伺服器法說簡報PPTX' },
      { fileName: 'notes-utf16.txt', body: utf16Txt, token: '雙位元組編碼紀要UTF16TXT' },
      { fileName: 'outlook.md', body: mdBytes, token: '先進封裝資本支出藍圖MDFILE' },
    ];

    for (const item of uploads) {
      const response = await fetch(`${uiUrl}/api/files?fileName=${encodeURIComponent(item.fileName)}&status=published`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(item.body),
      });
      expect(response.status).toBe(200);
      const saved = await response.json() as { outcome: string; indexed: boolean; document: { id: string; collectedAt: string } };
      expect(saved.outcome).toBe('created');
      expect(saved.indexed).toBe(true);
      expect(saved).not.toHaveProperty('indexMessage');
      expect(Number.isNaN(Date.parse(saved.document.collectedAt))).toBe(false);

      const searchRes = await (await fetch(`${uiUrl}/api/search?q=${encodeURIComponent(item.token)}`)).json() as { total: number; hits: Array<{ id: string }> };
      expect(searchRes.total).toBeGreaterThanOrEqual(1);
      expect(searchRes.hits.some((hit) => hit.id === saved.document.id)).toBe(true);
    }
  });

  it('rejects missing, empty, dot, or dot-dot fileName values with 400 invalid_request and empty uploads with 422 no_extractable_text', async () => {
    const { server } = await startRuntime();
    const uiUrl = server.listeners.ui.url;
    const body = Buffer.from('non-empty content', 'utf8');

    for (const query of ['', '?fileName=', '?fileName=%20%20', '?fileName=.', '?fileName=..']) {
      const response = await fetch(`${uiUrl}/api/files${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      });
      expect(response.status, query || '(missing)').toBe(400);
      expect((await response.json() as { error: { code: string } }).error.code, query || '(missing)').toBe('invalid_request');
    }

    const emptyUpload = await fetch(`${uiUrl}/api/files?fileName=empty.txt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(0),
    });
    expect(emptyUpload.status).toBe(422);
    expect((await emptyUpload.json() as { error: { code: string } }).error.code).toBe('no_extractable_text');
  });

  it('sanitizes POSIX and Windows path-traversal file names down to their basename when saving', async () => {
    const { server } = await startRuntime();
    const uiUrl = server.listeners.ui.url;

    const posix = await fetch(`${uiUrl}/api/files?fileName=${encodeURIComponent('../../evil.txt')}&status=published`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('posix traversal payload', 'utf8'),
    });
    expect(posix.status).toBe(200);
    const posixBody = await posix.json() as { outcome: string; document: { title: string; details: { fileName: string } } };
    expect(posixBody).toMatchObject({ outcome: 'created', document: { title: 'evil', details: { fileName: 'evil.txt' } } });

    const windows = await fetch(`${uiUrl}/api/files?fileName=${encodeURIComponent('..\\..\\evil.txt')}&status=published`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('windows traversal payload', 'utf8'),
    });
    expect(windows.status).toBe(200);
    const windowsBody = await windows.json() as { outcome: string; document: { title: string; details: { fileName: string } } };
    expect(windowsBody).toMatchObject({ outcome: 'created', document: { title: 'evil', details: { fileName: 'evil.txt' } } });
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
