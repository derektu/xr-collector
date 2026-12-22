#!/usr/bin/env node
// Whether the Desktop app starts correctly: the checkout's development Electron, or with --app a
// packaged app. It needs no network and touches nothing outside its run: the Vault holds one fixture
// document before launch, and nothing is subscribed or collected. Checks, in order:
//   STARTUP-01 the app runs the program under test with the run's profile, its own runtimes, and
//              the validation control channel closed (without the flag in development, and even
//              with XR_COLLECTOR_VALIDATION_CONTROL=1 when packaged);
//   STARTUP-02 the main window loads with no console error and no uncaught page error;
//   STARTUP-03 health answers 200 and search is ready;
//   STARTUP-04 the Agent API answers 200 with the key and 401 without it, and the build information
//              names the commit under test;
//   STARTUP-05 search finds the fixture document;
//   STARTUP-07 uploading minimal PDF, DOCX and CSV via Agent POST /api/files extracts and indexes
//              all three through the desktop worker so search finds every document ID;
//   STARTUP-06 the app quits through its own shutdown and leaves no process mentioning the run.
//
// One command, no interaction, window hidden; exit code 0 only when every check passed. Run from the
// worktree whose skill and code are under test:
//   node .claude/skills/verify/scripts/startup.mjs [--app <path>] [--evidence <dir>] [--issue <N>] [--label <name>]
// --app is a .app on macOS or release/win-unpacked/XR Collector.exe on Windows; without it the
// development Electron runs the checkout's build (npm run build). --evidence writes results.json,
// screenshots and the app's log to that folder (missing or empty); otherwise they go to a new folder
// .local/ticket-artifacts/<issue>/<label>-<local time>/, issue defaulting to startup and label to the
// target kind.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { stringify } from 'yaml';
import yazl from 'yazl';
import { recorder } from './lib/drive.mjs';
import { launchElectron } from './lib/electron.mjs';
import { checkoutRoot } from './lib/paths.mjs';
import { exe, samePath } from './lib/platform.mjs';
import { desktopTarget, runtimeBin } from './lib/target.mjs';
import { waitFor } from './lib/wait.mjs';

const { values: o } = parseArgs({ options: {
  app: { type: 'string' }, evidence: { type: 'string' }, issue: { type: 'string', default: 'startup' }, label: { type: 'string' },
} });
const KEYWORD = '啟動檢查關鍵詞';
const FIXTURE = { id: 'startup0001', title: '啟動檢查文件', content: `${KEYWORD}。這份文件只存在於本次隔離的啟動檢查。` };

/** Writes the fixture document into the Vault, as a collected YouTube transcript. */
async function seedVault({ vault }) {
  const folder = path.join(vault, 'documents', 'youtube');
  await mkdir(folder, { recursive: true });
  const metadata = {
    type: 'Transcript', title: FIXTURE.title, resource: `https://www.youtube.com/watch?v=${FIXTURE.id}`, tags: [],
    collector: { id: `youtube:${FIXTURE.id}`, source: 'youtube', source_id: FIXTURE.id, publisher: 'startup fixture',
      collected_at: '2026-10-25T00:00:00.000Z', content_extent: 'full', subtitle: { language_code: 'zh-Hant', kind: 'manual' }, source_tags: [] },
  };
  await writeFile(path.join(folder, `${FIXTURE.id}.md`), `---\n${stringify(metadata)}---\n\n${FIXTURE.content}\n`);
}

/** Builds a minimal single-page PDF 1.4 buffer containing ASCII `text`. */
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
  let cursor = Buffer.byteLength(header, 'ascii');
  for (const obj of objects) {
    offsets.push(cursor);
    const entry = `${obj}\n`;
    body += entry;
    cursor += Buffer.byteLength(entry, 'ascii');
  }
  const xrefLines = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, '0')} 00000 n `),
  ];
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;
  return Buffer.from(`${header}${body}${xrefLines.join('\n')}\n${trailer}`, 'ascii');
}

/** Builds a minimal OOXML .docx archive containing `paragraphText`. */
function makeMinimalDocx(paragraphText) {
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
    const chunks = [];
    zip.outputStream.on('data', (chunk) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    zip.end();
  });
}

const checkout = checkoutRoot();
const planned = desktopTarget({ checkout, app: o.app });
const packaged = planned.kind === 'packaged';
const desktop = await launchElectron({
  issue: o.issue, label: o.evidence ? o.label : (o.label ?? planned.kind), evidence: o.evidence, app: o.app, checkout, vault: 'selected',
  validationControl: packaged, prepareVault: seedVault,
});
// launchElectron refuses a target that is not ready and writes the failed results.json; past it,
// the paths below exist. The packaged app ships its runtimes in its resources, the development app
// runs the checkout's resources/bin/<platform>.
const ownBin = packaged ? path.join(planned.resources, 'bin') : runtimeBin(checkout);
console.log(`${desktop.target.kind} ${desktop.target.executable} ${desktop.target.version}, run ${desktop.runDir}, evidence ${desktop.evidence}`);
const record = recorder(desktop, () => desktop.window);
let closed = false;
/** Why the app could not be closed through its own shutdown; null once it closed. */
let closeFailure = null;
/** The processes mentioning the run that were still running after the app quit. */
let leftovers = [];

/** Quits the app and releases the run, once, from whatever point the check reached. */
async function shutDown() {
  if (closed) return;
  closed = true;
  await desktop.close().then((closing) => { leftovers = closing.leftovers; }, (error) => {
    closeFailure = error.message;
    console.error(`close failed: ${error.message}`);
  });
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { shutDown().finally(() => process.exit(1)); });

/** A request to the Agent API, with the key or without it; resolves with { status, body }. */
async function agent(connection, pathname, { key }) {
  const response = await fetch(`${connection.url}${pathname}`, key ? { headers: { authorization: `Bearer ${connection.token}` } } : {});
  return { status: response.status, body: await response.json().catch(() => null) };
}

// From here on every exit goes through shutDown, so the slot and the run folder are released.
try {
  await record.scenario('STARTUP-01', '啟動受測程式，profile 在 run 目錄，runtime 可執行且驗證控制通道關閉', async ({ expect, note }) => {
    const main = await desktop.app.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      appPath: app.getAppPath(),
      userData: app.getPath('userData'),
      resources: process.resourcesPath,
      validationControlEnv: process.env.XR_COLLECTOR_VALIDATION_CONTROL ?? null,
      validationControlExposed: typeof globalThis.__xrCollectorValidation !== 'undefined',
    }));
    note('main', main);
    note('target', desktop.target);
    expect(main.packaged === packaged, `app.isPackaged 為 ${main.packaged}，受測的是 ${desktop.target.kind}`, { id: 'startup.kind', expected: packaged, actual: main.packaged });
    if (packaged) {
      expect(samePath(main.appPath, path.join(planned.resources, 'app.asar')), `從 asar 載入：${main.appPath}`, { id: 'startup.asar', actual: main.appPath });
      expect(samePath(main.resources, planned.resources), `resources 在受測的 App 內：${main.resources}`, { id: 'startup.resources', expected: planned.resources, actual: main.resources });
    }
    expect(samePath(main.userData, desktop.profile), `profile 在 run 目錄：${main.userData}`, { id: 'startup.profile', expected: desktop.profile, actual: main.userData });
    expect(desktop.target.arch === process.arch, `受測程式的架構 ${desktop.target.arch} 與 Node 相同`, { id: 'startup.arch', expected: process.arch, actual: desktop.target.arch });
    const expectedValidationEnv = packaged ? '1' : null;
    expect(main.validationControlEnv === expectedValidationEnv,
      `XR_COLLECTOR_VALIDATION_CONTROL 為 ${main.validationControlEnv ?? '未設定'}`,
      { id: 'startup.validation-control-env', expected: expectedValidationEnv, actual: main.validationControlEnv });
    expect(!main.validationControlExposed,
      packaged ? '打包版即使帶入 XR_COLLECTOR_VALIDATION_CONTROL=1 仍不開啟驗證控制通道' : '一般啟動未開啟驗證控制通道',
      { id: 'startup.validation-control-disabled', expected: false, actual: main.validationControlExposed });
    const programs = { ytdlp: path.join(ownBin, 'yt-dlp', exe('yt-dlp')), deno: path.join(ownBin, exe('deno')) };
    const versions = Object.fromEntries(Object.entries(programs).map(([name, file]) => [name,
      execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim()]));
    note('runtimeVersions', versions);
    expect(Boolean(versions.ytdlp) && Boolean(versions.deno), `${ownBin} 的 yt-dlp 與 Deno 可執行`, { id: 'startup.runtimes', actual: versions });
  });

  await record.scenario('STARTUP-02', '主視窗載入，沒有 console error 與未捕捉的例外', async ({ expect, shot }) => {
    const window = desktop.window;
    await window.getByTestId('nav-documents').click({ timeout: 60_000 });
    await window.getByTestId('document-list').getByText(FIXTURE.title).first().waitFor({ timeout: 60_000 });
    expect(desktop.pageErrors.length === 0, `未捕捉的例外 ${desktop.pageErrors.length} 個`, { id: 'startup.page-errors', expected: [], actual: desktop.pageErrors });
    expect(desktop.consoleErrors.length === 0, `console error ${desktop.consoleErrors.length} 個`, { id: 'startup.console-errors', expected: [], actual: desktop.consoleErrors });
    await shot('loaded');
  });

  await record.scenario('STARTUP-03', 'health 回 200，搜尋 ready', async ({ expect }) => {
    const health = await fetch(`${desktop.url}/api/health`);
    expect(health.status === 200, `health 回 ${health.status}`, { id: 'startup.health', expected: 200, actual: health.status });
    const search = await waitFor(async () => {
      const { status } = await desktop.api('/api/search/status');
      return status?.state === 'ready' ? status : null;
    }, 'search is ready', { timeout: 60_000 }).catch(async () => (await desktop.api('/api/search/status')).status);
    expect(search?.state === 'ready', `搜尋狀態為 ${search?.state}`, { id: 'startup.search-ready', expected: 'ready', actual: search });
  });

  await record.scenario('STARTUP-04', 'Agent 驗金鑰，build 資訊是受測版本', async ({ expect, note }) => {
    const connection = (await desktop.api('/api/device/agent/connection')).connection;
    note('agentUrl', connection.url);
    const withKey = await agent(connection, '/api/health', { key: true });
    const withoutKey = await agent(connection, '/api/health', { key: false });
    expect(withKey.status === 200, `Agent 帶金鑰回 ${withKey.status}`, { id: 'startup.agent-key', expected: 200, actual: withKey.status });
    expect(withoutKey.status === 401, `Agent 不帶金鑰回 ${withoutKey.status}`, { id: 'startup.agent-no-key', expected: 401, actual: withoutKey.status });
    const build = (await agent(connection, '/api/device/build-info', { key: true })).body?.buildInfo;
    note('buildInfo', build);
    // A packaged build is made only from a clean commit; a development build records whether the
    // checkout had uncommitted changes, which must match the checkout now.
    const expected = { kind: desktop.target.kind, commit: desktop.commit, sourceDirty: packaged ? false : desktop.dirty };
    const actual = { kind: build?.kind, commit: build?.commit, sourceDirty: build?.sourceDirty };
    expect(JSON.stringify(actual) === JSON.stringify(expected),
      `build 資訊對應受測版本${packaged ? '' : '（不同時先 npm run build）'}：${JSON.stringify(actual)}`, { id: 'startup.build-commit', expected, actual });
  });

  await record.scenario('STARTUP-05', '搜尋找到預放的文件', async ({ expect }) => {
    const search = await waitFor(async () => {
      const result = await desktop.api(`/api/search?q=${encodeURIComponent(KEYWORD)}`);
      return result.total >= 1 ? result : null;
    }, 'search finds the fixture', { timeout: 60_000 }).catch(() => desktop.api(`/api/search?q=${encodeURIComponent(KEYWORD)}`));
    const ids = search.hits.map((hit) => hit.id);
    expect(search.total === 1 && ids[0] === `youtube:${FIXTURE.id}`, `搜尋找到預放的文件：${ids.join('、') || '無'}`, { id: 'startup.search-hit', expected: [`youtube:${FIXTURE.id}`], actual: ids });
  });

  await record.scenario('STARTUP-07', '經 Agent API 上傳 PDF、DOCX 與 CSV 並擷取入庫可搜尋', async ({ expect, note }) => {
    const connection = (await desktop.api('/api/device/agent/connection')).connection;
    const samples = [
      { kind: 'pdf', fileName: 'startup-extract.pdf', token: 'StartupPdfExtractToken2026', bytes: makeMinimalPdf('StartupPdfExtractToken2026') },
      { kind: 'docx', fileName: 'startup-extract.docx', token: 'StartupDocxExtractToken2026', bytes: await makeMinimalDocx('啟動檢查檔案擷取 StartupDocxExtractToken2026') },
      { kind: 'csv', fileName: 'startup-extract.csv', token: 'StartupCsvExtractToken2026', bytes: Buffer.from('項目,內容\n啟動檢查,StartupCsvExtractToken2026\n', 'utf8') },
    ];
    const uploaded = [];
    for (const sample of samples) {
      const response = await fetch(`${connection.url}/api/files?fileName=${encodeURIComponent(sample.fileName)}&status=published`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array(sample.bytes),
      });
      const body = await response.json().catch(() => null);
      const docId = body?.document?.id ?? null;
      const created = response.status === 200 && body?.outcome === 'created' && body?.indexed === true && typeof docId === 'string';
      uploaded.push({ kind: sample.kind, fileName: sample.fileName, status: response.status, outcome: body?.outcome ?? null, indexed: body?.indexed ?? null, id: docId });
      expect(created, `上傳 ${sample.fileName} 回 ${response.status}（outcome=${body?.outcome}，indexed=${body?.indexed}）`, {
        id: `startup.file-upload-${sample.kind}`,
        expected: { status: 200, outcome: 'created', indexed: true },
        actual: { status: response.status, outcome: body?.outcome ?? null, indexed: body?.indexed ?? null, error: body?.error ?? null },
      });
      if (!docId) continue;
      const search = await waitFor(async () => {
        const result = await desktop.api(`/api/search?q=${encodeURIComponent(sample.token)}`);
        return result.hits.some((hit) => hit.id === docId) ? result : null;
      }, `search finds uploaded ${sample.kind}`, { timeout: 60_000 }).catch(() => desktop.api(`/api/search?q=${encodeURIComponent(sample.token)}`));
      const hitIds = search.hits.map((hit) => hit.id);
      expect(hitIds.includes(docId), `搜尋找到上傳的 ${sample.fileName}（${docId}）：${hitIds.join('、') || '無'}`, {
        id: `startup.file-search-${sample.kind}`,
        expected: docId,
        actual: hitIds,
      });
    }
    note('uploadedFiles', uploaded);
  });

  await shutDown();
  await record.scenario('STARTUP-06', '經自己的結束流程關閉，沒有殘留程序', async ({ expect }) => {
    expect(closeFailure === null, `App 經自己的結束流程關閉${closeFailure ? `：${closeFailure}` : ''}`, { id: 'startup.quit', expected: null, actual: closeFailure });
    expect(leftovers.length === 0, `App 結束後命令列含有 run 目錄的程序 ${leftovers.length} 個`, { id: 'startup.leftovers', expected: [], actual: leftovers });
  });

  const passed = await record.finish({ consoleErrors: desktop.consoleErrors, pageErrors: desktop.pageErrors });
  console.log(`${passed ? 'PASS' : 'FAIL'} startup (${desktop.target.kind}), results in ${desktop.evidence}/results.json`);
  process.exitCode = passed ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await shutDown();
  await record.finish({ consoleErrors: desktop.consoleErrors, pageErrors: desktop.pageErrors, error: String(error.stack ?? error),
    ...(closeFailure ? { cleanupError: closeFailure } : {}) }).catch(() => undefined);
} finally {
  await shutDown();
}
