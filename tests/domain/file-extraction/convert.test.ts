// Broken, local file extraction misclassifies formats, garbles Big5/UTF-16 text, silently truncates
// oversized PDFs, alters user Markdown, or accepts disguised binaries.
import crypto from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import yazl from 'yazl';
import { convertDocument } from '../../../src/domain/file-extraction/convert.js';
import { analyzeMarkdown, normalizeMarkdown } from '../../../src/domain/file-extraction/post-process.js';
import { sniffKind } from '../../../src/domain/file-extraction/sniff.js';
import { decodeTextBytes } from '../../../src/domain/file-extraction/text-decode.js';

const cleanups: string[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'xr-file-extract-'));
  cleanups.push(dir);
  return dir;
}

function makeFakeEncryptedOle2(): Buffer {
  const header = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const marker = Buffer.from('EncryptedPackage', 'utf16le');
  return Buffer.concat([header, Buffer.alloc(64), marker, Buffer.alloc(64)]);
}

function makeMinimalPdf(pages: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  const fontId = 3 + pages.length * 2;

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  for (let i = 0; i < pages.length; i += 1) {
    pageIds.push(3 + i * 2);
  }
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj`);

  for (let i = 0; i < pages.length; i += 1) {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    const text = pages[i] ?? '';
    const stream = text
      ? `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/gu, '\\$&')}) Tj ET`
      : '';
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj`,
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream\nendobj`,
    );
  }
  objects.push(`${fontId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj`);

  const header = '%PDF-1.4\n';
  let body = '';
  const offsets: number[] = [0];
  let cursor = Buffer.byteLength(header, 'ascii');
  for (const obj of objects) {
    offsets.push(cursor);
    const entry = `${obj}\n`;
    body += entry;
    cursor += Buffer.byteLength(entry, 'ascii');
  }
  const xrefStart = cursor;
  const xrefLines = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, '0')} 00000 n `),
  ];
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(`${header}${body}${xrefLines.join('\n')}\n${trailer}`, 'ascii');
}

const PDF_PASSWORD_PADDING = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function rc4Bytes(key: Buffer, data: Buffer): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
    out[k] = data[k]! ^ s[(s[i]! + s[j]!) & 255]!;
  }
  return out;
}

function makePasswordProtectedPdf(userPassword: string): Buffer {
  const pad = (pw: string) => Buffer.concat([Buffer.from(pw, 'latin1'), PDF_PASSWORD_PADDING]).subarray(0, 32);
  const fileId = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const ownerKey = crypto.createHash('md5').update(pad('ownerpass')).digest().subarray(0, 5);
  const ownerEntry = rc4Bytes(ownerKey, pad(userPassword));
  const permissions = -4;
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(permissions, 0);
  const encryptionKey = crypto
    .createHash('md5')
    .update(Buffer.concat([pad(userPassword), ownerEntry, pBuf, fileId]))
    .digest()
    .subarray(0, 5);
  const userEntry = rc4Bytes(encryptionKey, PDF_PASSWORD_PADDING);

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj',
    `4 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <${ownerEntry.toString('hex')}> /U <${userEntry.toString('hex')}> /P ${permissions} >>\nendobj`,
  ];
  const header = '%PDF-1.4\n';
  let body = '';
  const offsets: number[] = [0];
  let cursor = Buffer.byteLength(header, 'ascii');
  for (const obj of objects) {
    offsets.push(cursor);
    const entry = `${obj}\n`;
    body += entry;
    cursor += Buffer.byteLength(entry, 'ascii');
  }
  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, '0')} 00000 n `),
  ].join('\n');
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<${fileId.toString('hex')}> <${fileId.toString('hex')}>] >>\nstartxref\n${cursor}\n%%EOF\n`;
  return Buffer.from(`${header}${body}${xref}\n${trailer}`, 'ascii');
}

function zipEntriesBuffer(entries: ReadonlyArray<[string, string]>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const [name, content] of entries) zip.addBuffer(Buffer.from(content, 'utf8'), name);
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    zip.end();
  });
}

function makeMinimalXlsx(sheetTitle: string, cellValue: string): Promise<Buffer> {
  return zipEntriesBuffer([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetTitle}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${cellValue}</t></is></c></row></sheetData></worksheet>`],
  ]);
}

function makeMinimalPptx(slideText: string): Promise<Buffer> {
  return zipEntriesBuffer([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'],
    ['ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'],
    ['ppt/_rels/presentation.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'],
    ['ppt/slides/slide1.xml', `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:t>${slideText}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`],
  ]);
}

function makeMinimalDocx(paragraphText: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    const contentTypes = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
    const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
    const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${paragraphText}</w:t></w:r></w:p>
  </w:body>
</w:document>`;
    zip.addBuffer(Buffer.from(contentTypes, 'utf8'), '[Content_Types].xml');
    zip.addBuffer(Buffer.from(rels, 'utf8'), '_rels/.rels');
    zip.addBuffer(Buffer.from(docXml, 'utf8'), 'word/document.xml');
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    zip.end();
  });
}

describe('file extraction conversion and format guards', () => {
  it('decodes UTF-8 BOM, UTF-16 LE/BE, and Big5 while rejecting binary NUL and mojibake', () => {
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('台積電財報\r\n第二行', 'utf8')]);
    expect(decodeTextBytes(utf8Bom)).toEqual({ ok: true, encoding: 'utf-8-bom', text: '台積電財報\n第二行' });

    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('台灣測試', 'utf16le')]);
    expect(decodeTextBytes(utf16le)).toEqual({ ok: true, encoding: 'utf-16le', text: '台灣測試' });

    const big5 = Buffer.from([0xa4, 0xa4, 0xa4, 0xe5, 0xb4, 0xfa, 0xb8, 0xd5]);
    expect(decodeTextBytes(big5)).toEqual({ ok: true, encoding: 'big5', text: '中文測試' });

    const lateNul = Buffer.concat([Buffer.alloc(9000, 0x41), Buffer.from([0x00, 0x42])]);
    expect(decodeTextBytes(lateNul)).toMatchObject({ ok: false, code: 'unsupported_format' });

    const garbage = Buffer.from(Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? 0x80 : 0x01)));
    expect(decodeTextBytes(garbage)).toMatchObject({ ok: false, code: 'unsupported_encoding' });
  });

  it('normalizes inline HTML tags outside code spans and fenced code blocks while keeping images intact by default', () => {
    const input = [
      'Amount: <u>100</u> <s>old</s> 10<sup>6</sup> H<sub>2</sub>O',
      '',
      'Inline code: `<u>keep</u> 10<sup>6</sup>` and Use `<br>` tag',
      '',
      '```html',
      '<u>fenced</u><br>10<sup>6</sup>',
      '```',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| line1<br>line2 | ![chart](local.png) |',
    ].join('\n');

    const output = normalizeMarkdown(input);
    expect(output).toContain('Amount: 100 ~~old~~ 10^6 H2O');
    expect(output).toContain('Inline code: `<u>keep</u> 10<sup>6</sup>` and Use `<br>` tag');
    expect(output).toContain('<u>fenced</u><br>10<sup>6</sup>');
    expect(output).toContain('| line1 line2 | ![chart](local.png) |');

    const nasty = `${'P <a b '.repeat(10_000)}${'![a '.repeat(10_000)}`;
    expect(analyzeMarkdown(nasty).chars).toBe(nasty.length);
    expect(normalizeMarkdown(nasty).length).toBeGreaterThan(0);
  });

  it('preserves user Markdown files verbatim without engine post-processing', async () => {
    const dir = await tempDir();
    const mdPath = path.join(dir, 'notes.md');
    const content = [
      '    indented lead line',
      '',
      'Formula: 10<sup>6</sup> and <u>underline</u>',
      '',
      '![local](./diagram.png)',
    ].join('\n');
    await writeFile(mdPath, content, 'utf8');

    const result = await convertDocument(mdPath);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.markdown).toBe(content);
      expect(result.engine).toBe('plain-text');
    }
  });

  it('extracts PDF text, rejects scanned empty PDFs, rejects corrupt PDFs, and refuses PDFs over maxPdfPages without silent truncation', async () => {
    const dir = await tempDir();
    const validPdf = path.join(dir, 'report.pdf');
    const multiPagePdf = path.join(dir, 'three-pages.pdf');
    const emptyPdf = path.join(dir, 'scanned.pdf');
    const corruptPdf = path.join(dir, 'corrupt.pdf');
    const encryptedPdf = path.join(dir, 'locked.pdf');

    await writeFile(validPdf, makeMinimalPdf(['Quarterly Revenue Report 2026']));
    await writeFile(multiPagePdf, makeMinimalPdf(['Page One Text', 'Page Two Text', 'Page Three Text']));
    await writeFile(emptyPdf, makeMinimalPdf(['']));
    await writeFile(corruptPdf, Buffer.from('%PDF-1.7\nCORRUPT GARBAGE'));
    await writeFile(encryptedPdf, makePasswordProtectedPdf('secret123'));

    const valid = await convertDocument(validPdf);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.engine).toBe('liteparse');
      expect(valid.markdown).toContain('Quarterly Revenue Report 2026');
      expect(valid.pages?.total).toBe(1);
    }

    const tooMany = await convertDocument(multiPagePdf, { maxPdfPages: 2 });
    expect(tooMany).toMatchObject({ ok: false, code: 'too_many_pages' });

    const scanned = await convertDocument(emptyPdf);
    expect(scanned).toMatchObject({ ok: false, code: 'no_extractable_text' });

    const corrupt = await convertDocument(corruptPdf);
    expect(corrupt).toMatchObject({ ok: false, code: 'malformed_file' });

    const locked = await convertDocument(encryptedPdf);
    expect(locked).toMatchObject({ ok: false, code: 'encrypted_file' });
  });

  it('extracts .docx and rescues misnamed .docx saved as .doc via magic-byte sniffing, and rejects encrypted Office files', async () => {
    const dir = await tempDir();
    const docxBytes = await makeMinimalDocx('Taiwan Semiconductor Revenue Growth');
    const docxPath = path.join(dir, 'summary.docx');
    const misnamedPath = path.join(dir, 'misnamed.doc');
    const encryptedPath = path.join(dir, 'secret.docx');

    await writeFile(docxPath, docxBytes);
    await writeFile(misnamedPath, docxBytes);
    await writeFile(encryptedPath, makeFakeEncryptedOle2());

    const normal = await convertDocument(docxPath);
    expect(normal.ok).toBe(true);
    if (normal.ok) {
      expect(normal.engine).toBe('anydoc-wasm');
      expect(normal.markdown).toContain('Taiwan Semiconductor Revenue Growth');
    }

    const rescued = await convertDocument(misnamedPath);
    expect(rescued.ok).toBe(true);
    if (rescued.ok) {
      expect(rescued.markdown).toContain('Taiwan Semiconductor Revenue Growth');
    }

    const encrypted = await convertDocument(encryptedPath);
    expect(encrypted).toMatchObject({ ok: false, code: 'encrypted_file' });
  });

  it('extracts .xlsx spreadsheets and .pptx presentations into Markdown', async () => {
    const dir = await tempDir();
    const xlsxPath = path.join(dir, 'financials.xlsx');
    const pptxPath = path.join(dir, 'briefing.pptx');
    await writeFile(xlsxPath, await makeMinimalXlsx('Q4營收', '晶圓代工產能滿載指標XLSX'));
    await writeFile(pptxPath, await makeMinimalPptx('高效能伺服器法說簡報PPTX'));

    const xlsx = await convertDocument(xlsxPath);
    expect(xlsx.ok).toBe(true);
    if (xlsx.ok) {
      expect(xlsx.markdown).toContain('晶圓代工產能滿載指標XLSX');
    }

    const pptx = await convertDocument(pptxPath);
    expect(pptx.ok).toBe(true);
    if (pptx.ok) {
      expect(pptx.markdown).toContain('高效能伺服器法說簡報PPTX');
    }
  });

  it('decodes Big5 CSV into a Markdown table without PDF/Office HTML post-processing and rejects binary containers renamed to .csv', async () => {
    const dir = await tempDir();
    const big5Csv = path.join(dir, 'revenue.csv');
    const htmlCellCsv = path.join(dir, 'cells.csv');
    const zipAsCsv = path.join(dir, 'fake.csv');

    const big5Row = Buffer.concat([
      Buffer.from([0xa4, 0xa4, 0xa4, 0xe5, 0x2c, 0xb4, 0xfa, 0xb8, 0xd5, 0x0a]),
      Buffer.from([0xa5, 0x78, 0xc6, 0x57]),
      Buffer.from(',100\n', 'ascii'),
    ]);
    await writeFile(big5Csv, big5Row);
    await writeFile(htmlCellCsv, 'Tag,Value\n<u>raw</u>,10<sup>6</sup>\n', 'utf8');
    await writeFile(zipAsCsv, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('FAKE_ZIP')]));

    const decoded = await convertDocument(big5Csv);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.textEncoding).toBe('big5');
      expect(decoded.warnings).toContain('decoded_as_big5');
      expect(decoded.markdown).toContain('中文');
      expect(decoded.markdown).toContain('台灣');
    }

    const rawCsv = await convertDocument(htmlCellCsv, { measurePostProcessEffect: true });
    expect(rawCsv.ok).toBe(true);
    if (rawCsv.ok) {
      expect(rawCsv.postProcessEffect).toBeNull();
      expect(rawCsv.markdown).not.toContain('10^6');
      expect(rawCsv.markdown).toContain('raw');
      expect(rawCsv.markdown).toContain('sup');
    }

    const disguised = await convertDocument(zipAsCsv);
    expect(disguised).toMatchObject({ ok: false, code: 'unsupported_format' });
  });

  it('extracts local HTML files without fabricating local.file links, falls back on short HTML, and rejects empty HTML', async () => {
    const dir = await tempDir();
    const articleHtml = path.join(dir, 'saved-page.html');
    const shortHtml = path.join(dir, 'short-memo.html');
    const emptyHtml = path.join(dir, 'empty.htm');

    const bodyParagraph = '這是一段足夠長度的繁體中文財經研究文章正文，涵蓋半導體製程演進、先進封裝產能擴張、伺服器需求成長與資本支出規劃等重點資訊。'.repeat(5);
    await writeFile(
      articleHtml,
      `<!doctype html><html><head><title>台股半導體研究筆記</title></head><body><article><h1>台股半導體研究筆記</h1><p>${bodyParagraph} 請見 <a href="appendix.html">附錄</a>、<a href="#sec2">第二節</a>與 <a href="https://example.com/report">官網報告</a>。</p></article></body></html>`,
      'utf8',
    );
    await writeFile(
      shortHtml,
      '<!doctype html><html><head><title>短報備忘</title></head><body><h1>短報備忘</h1><p>本季毛利率預估維持 55%，資本支出聚焦先進封裝與 AI 伺服器供應鏈。參考 <a href="appendix.html">附錄</a>、<a href="#notes">備註</a>與 <a href="https://example.com/brief">公開資訊</a>。</p></body></html>',
      'utf8',
    );
    await writeFile(emptyHtml, '<!doctype html><html><head><title>空白頁</title></head><body><script>const x = 1;</script></body></html>', 'utf8');

    const extracted = await convertDocument(articleHtml);
    expect(extracted.ok).toBe(true);
    if (extracted.ok) {
      expect(extracted.engine).toBe('readability');
      expect(extracted.extractedTitle).toBe('台股半導體研究筆記');
      expect(extracted.markdown).toContain('先進封裝產能擴張');
      expect(extracted.markdown).toContain('附錄');
      expect(extracted.markdown).toContain('第二節');
      expect(extracted.markdown).toContain('[官網報告](https://example.com/report)');
      expect(extracted.markdown).not.toContain('local.file');
    }

    const shortExtracted = await convertDocument(shortHtml);
    expect(shortExtracted.ok).toBe(true);
    if (shortExtracted.ok) {
      expect(shortExtracted.extractedTitle).toBe('短報備忘');
      expect(shortExtracted.markdown).toContain('毛利率預估維持 55%');
      expect(shortExtracted.markdown).toContain('附錄');
      expect(shortExtracted.markdown).toContain('[公開資訊](https://example.com/brief)');
      expect(shortExtracted.markdown).not.toContain('local.file');
    }

    const empty = await convertDocument(emptyHtml);
    expect(empty).toMatchObject({ ok: false, code: 'no_extractable_text' });
  });

  it('rejects unsupported extensions, oversized raw files, and oversized extracted output', async () => {
    const dir = await tempDir();
    const odtPath = path.join(dir, 'legacy.odt');
    const bigTxt = path.join(dir, 'big.txt');
    await writeFile(odtPath, 'not supported', 'utf8');
    await writeFile(bigTxt, 'A'.repeat(2048), 'utf8');

    expect(sniffKind(Buffer.from('hello'), 'legacy.odt')).toMatchObject({ kind: 'unsupported', ext: 'odt' });
    const unsupported = await convertDocument(odtPath);
    expect(unsupported).toMatchObject({
      ok: false,
      code: 'unsupported_format',
      engine: null,
      outputChars: null,
      pages: null,
      exitCode: null,
      signal: null,
      stderr: null,
      workerRssMB: null,
    });
    expect(await convertDocument(bigTxt, { maxFileBytes: 1024 })).toMatchObject({ ok: false, code: 'file_too_large' });
    expect(await convertDocument(bigTxt, { maxOutputChars: 500 })).toMatchObject({ ok: false, code: 'output_too_large' });

    const withMarkdown = await convertDocument(bigTxt);
    expect(withMarkdown.ok).toBe(true);
    if (withMarkdown.ok) expect(withMarkdown.markdown.length).toBe(2048);

    const metricsOnly = await convertDocument(bigTxt, { returnMarkdown: false });
    expect(metricsOnly.ok).toBe(true);
    if (metricsOnly.ok) expect(metricsOnly.markdown).toBeNull();
  });
});
