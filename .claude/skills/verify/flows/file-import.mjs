// Guards users and Agents against broken local file import: bad files blocking the batch or
// crashing the host, unsupported files missing upfront feedback, broken Reader navigation or
// missing deduplication when re-adding identical content, Agent POST /api/files missing auth or
// accepting arbitrary local paths, and imported files failing to appear in full-text search.
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import yazl from 'yazl';

export const name = 'file-import';
export const title = '加入本機檔案：多檔選取、擷取完成、開啟閱讀頁、去重與 Agent API 授權搜尋';
export const covers = ['file-add-dialog', 'file-open-and-dedup', 'file-agent-api'];

function makeMinimalPdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/gu, '\\$&')}) Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream\nendobj`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj',
  ];
  const header = '%PDF-1.4\n';
  let body = '';
  const offsets = [0];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    const entry = `${obj}\n`;
    body += entry;
    cursor += entry.length;
  }
  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, '0')} 00000 n `),
  ].join('\n');
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;
  return Buffer.from(`${header}${body}${xref}\n${trailer}`, 'ascii');
}

function makeMinimalDocx(paragraphText) {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>', 'utf8'), '[Content_Types].xml');
    zip.addBuffer(Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>', 'utf8'), '_rels/.rels');
    zip.addBuffer(Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${paragraphText}</w:t></w:r></w:p></w:body></w:document>`, 'utf8'), 'word/document.xml');
    const chunks = [];
    zip.outputStream.on('data', (chunk) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    zip.end();
  });
}

export async function run({ instance, page, record, waitFor }) {
  const by = (id) => page.getByTestId(id);
  const scratch = await mkdtemp(path.join(tmpdir(), 'xr-flow-file-import-'));
  const pdfPath = path.join(scratch, 'quarterly-report.pdf');
  const docxPath = path.join(scratch, 'supply-chain.docx');
  const big5CsvPath = path.join(scratch, 'revenue-big5.csv');
  const htmlPath = path.join(scratch, 'memo.html');
  const odtPath = path.join(scratch, 'unsupported.odt');
  const corruptPdfPath = path.join(scratch, 'broken.pdf');
  const agentTxtPath = path.join(scratch, 'agent-brief-utf16.txt');

  await writeFile(pdfPath, makeMinimalPdf('Synthetic Semiconductor Quarterly Report 2026'));
  await writeFile(docxPath, await makeMinimalDocx('先進封裝產能擴張評估報告'));
  await writeFile(big5CsvPath, Buffer.concat([
    Buffer.from([0xa4, 0xa4, 0xa4, 0xe5, 0x2c, 0xb4, 0xfa, 0xb8, 0xd5, 0x0a]),
    Buffer.from([0xa5, 0x78, 0xc6, 0x57]),
    Buffer.from(',2048\n', 'ascii'),
  ]));
  await writeFile(htmlPath, '<!doctype html><html><head><title>本機短篇研究備忘</title></head><body><h1>本機短篇研究備忘</h1><p>本季毛利率預估維持高檔，詳見 <a href="appendix.html">附錄</a> 與 <a href="https://example.com/brief">公開資訊</a>。</p></body></html>', 'utf8');
  await writeFile(odtPath, 'unsupported odt', 'utf8');
  await writeFile(corruptPdfPath, Buffer.from('%PDF-1.7\nCORRUPT_PAYLOAD'));
  const agentUtf16Bytes = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('Agent 上傳的法說會重點紀錄：高速運算晶片需求強勁。', 'utf16le'),
  ]);
  await writeFile(agentTxtPath, agentUtf16Bytes);

  const openFileDialog = async () => {
    const emptyBtn = by('add-document-empty');
    if (await emptyBtn.count() > 0) await emptyBtn.click();
    else await by('add-document').click();
    await by('add-item-file').click();
    const dialog = by('add-file-dialog');
    await dialog.waitFor();
    return dialog;
  };

  try {
    await page.goto(`${instance.url}/documents`);
    await by('page-documents').waitFor();

    await record.scenario('FILE-1', '多檔選取即時標示不支援並可移除，擷取完成含已加入與獨立失敗列', async ({ expect, themed }) => {
      const dialog = await openFileDialog();
      const initialPhase = await dialog.getAttribute('data-phase');
      const confirmDisabled = await by('add-file-confirm').isDisabled();
      expect(initialPhase === 'empty' && confirmDisabled, '空白狀態停用加入按鈕',
        { id: 'file.dialog.empty', expected: { phase: 'empty', disabled: true }, actual: { phase: initialPhase, disabled: confirmDisabled } });

      await by('add-file-input').setInputFiles([pdfPath, docxPath, big5CsvPath, htmlPath, odtPath, corruptPdfPath]);
      await waitFor(async () => await dialog.getAttribute('data-phase') === 'selected', 'selected phase');
      const invalidRows = page.locator('[data-testid="add-file-row"][data-status="invalid"]');
      const invalidBefore = await invalidRows.count();
      expect(invalidBefore === 1, '不支援的 .odt 於選取階段標示為 invalid',
        { id: 'file.dialog.invalid-marked', expected: 1, actual: invalidBefore });
      await themed('selected');

      await invalidRows.first().getByTestId('add-file-remove').click();
      const invalidAfter = await invalidRows.count();
      expect(invalidAfter === 0, '移除後不支援列消失',
        { id: 'file.dialog.invalid-removed', expected: 0, actual: invalidAfter });

      await by('add-file-confirm').click();
      await waitFor(async () => await dialog.getAttribute('data-phase') === 'done', 'extraction done', { timeout: 25_000 });
      const created = await page.locator('[data-testid="add-file-row"][data-status="created"]').count();
      const failed = await page.locator('[data-testid="add-file-row"][data-status="failed"]').count();
      const doneBtn = await by('add-file-done').count();
      expect(created === 4 && failed === 1 && doneBtn === 1, '4 份成功、1 份損毀 PDF 獨立失敗、完成頁僅保留單一完成按鈕',
        { id: 'file.dialog.done', expected: { created: 4, failed: 1, doneBtn: 1 }, actual: { created, failed, doneBtn } });
      await themed('done');
    });

    await record.scenario('FILE-2', '點開啟進入閱讀頁並驗證 Vault 檔案，重複加入相同內容回報已存在且不增加文件數', async ({ expect, shot }) => {
      const targetRow = page.locator('[data-testid="add-file-row"][data-file-name="memo.html"]');
      await targetRow.getByTestId('add-file-open').click();
      await by('reader-title-input').waitFor();
      const titleVal = await by('reader-title-input').inputValue();
      expect(titleVal === '本機短篇研究備忘', 'HTML 文件閱讀頁顯示 <title> 標題',
        { id: 'file.reader.opened', expected: '本機短篇研究備忘', actual: titleVal });
      await shot('reader');

      const vaultFilesDir = path.join(instance.runDir, 'vault', 'documents', 'file');
      const diskFiles = await readdir(vaultFilesDir);
      const sample = await readFile(path.join(vaultFilesDir, diskFiles[0]), 'utf8');
      expect(diskFiles.length === 4 && sample.includes('type: File') && sample.includes('source: file'), 'Vault 寫入 4 份 File frontmatter Markdown',
        { id: 'file.vault.written', expected: 4, actual: diskFiles.length });

      const before = await instance.api('/api/documents?sourceType=file&limit=50');
      const allHaveCollectedAt = before.documents.every((doc) => !Number.isNaN(Date.parse(doc.collectedAt)));
      expect(allHaveCollectedAt, '所有匯入文件皆帶有效 collectedAt',
        { id: 'file.metadata.collectedAt', expected: true, actual: allHaveCollectedAt });

      await by('nav-documents').click();
      await by('page-documents').waitFor();
      const dialog = await openFileDialog();
      await by('add-file-input').setInputFiles([pdfPath]);
      await waitFor(async () => await dialog.getAttribute('data-phase') === 'selected', 'selected for dedup');
      await by('add-file-confirm').click();
      await waitFor(async () => await dialog.getAttribute('data-phase') === 'done', 'done for dedup', { timeout: 20_000 });
      const existing = await page.locator('[data-testid="add-file-row"][data-status="existing"]').count();
      expect(existing === 1, '重複內容回報已存在',
        { id: 'file.dedup.existing', expected: 1, actual: existing });
      await by('add-file-done').click();
      await dialog.waitFor({ state: 'detached' });

      const after = await instance.api('/api/documents?sourceType=file&limit=50');
      expect(after.total === before.total, '重複加入後文件數不變',
        { id: 'file.dedup.total-unchanged', expected: before.total, actual: after.total });
    });

    await record.scenario('FILE-3', 'Agent POST /api/files 需 Bearer 授權且只接受 octet-stream，成功匯入後可全文檢索', async ({ expect }) => {
      const { connection } = await instance.api('/api/device/agent/connection');
      const { connection: extConn } = await instance.api('/api/device/extension/connection');
      const before = await instance.api('/api/documents?sourceType=file&limit=50');

      const noAuth = await fetch(`${connection.url}/api/files?fileName=agent-brief-utf16.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: agentUtf16Bytes,
      });
      const extAuth = await fetch(`${connection.url}/api/files?fileName=agent-brief-utf16.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${extConn.token}` },
        body: agentUtf16Bytes,
      });
      const jsonPath = await fetch(`${connection.url}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.token}` },
        body: JSON.stringify({ path: agentTxtPath, status: 'published' }),
      });
      const afterRefusal = await instance.api('/api/documents?sourceType=file&limit=50');
      expect(noAuth.status === 401 && extAuth.status === 401 && jsonPath.status === 415 && afterRefusal.total === before.total,
        '未授權 401、Extension 金鑰 401、JSON path 415 且不寫入任何文件',
        { id: 'file.agent.refusals', expected: { noAuth: 401, extAuth: 401, jsonPath: 415, total: before.total }, actual: { noAuth: noAuth.status, extAuth: extAuth.status, jsonPath: jsonPath.status, total: afterRefusal.total } });

      const ok = await fetch(`${connection.url}/api/files?fileName=${encodeURIComponent('agent-brief-utf16.txt')}&status=draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${connection.token}` },
        body: agentUtf16Bytes,
      });
      const okBody = await ok.json();
      expect(ok.status === 200 && okBody.outcome === 'created' && okBody.document.status === 'draft' && !Number.isNaN(Date.parse(okBody.document.collectedAt)),
        'Agent 以 octet-stream 上傳 UTF-16 文字檔建立草稿成功',
        { id: 'file.agent.upload', expected: { status: 200, outcome: 'created', docStatus: 'draft' }, actual: { status: ok.status, outcome: okBody.outcome, docStatus: okBody.document?.status } });

      const searchRes = await instance.api(`/api/search?q=${encodeURIComponent('高速運算晶片')}`);
      const matched = searchRes.hits.some((hit) => hit.id === okBody.document.id);
      expect(searchRes.total >= 1 && matched, 'Agent 上傳的文件立即進入全文搜尋索引',
        { id: 'file.agent.search', expected: true, actual: matched });
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
