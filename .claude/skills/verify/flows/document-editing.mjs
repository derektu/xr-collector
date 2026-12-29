// Broken, editing in the Reader fails to save or rewrites untouched Markdown blocks, toolbar
// formatting writes wrong Markdown, discard or leave confirmations drop unsaved edits, external
// edits are silently overwritten, plain link clicks leave editing or modifier clicks fail to open,
// or creating/abandoning notes creates wrong files or empty files in the Vault.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { collect, idle } from '../scripts/lib/seed.mjs';
import { vaultIds } from './lib/document-ids.mjs';
import { writeText } from './lib/files.mjs';

export const name = 'document-editing';
export const title = '閱讀頁編輯、別處修改衝突、內文連結與寫筆記';
export const covers = ['reader-edit', 'reader-links', 'note-write'];

const BODY = `The model isn't predictable. It's kind of like Snape's potions class.

\\>\\> As you're hiring PMs these days, is there anything you look for? \\>\\> We look for PMs who \\[music\\] have an opinion.

| 欄 | 值 |
|:-|-:|
| a | 1 |

~~~js
const kept = true;
~~~

<div align="center">HTML 區塊</div>

* 項目一
* 項目二

Last paragraph of the transcript.
`;

const LINE_END = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';
const noteFiles = (state) => (state.vault.documents ?? []).filter((document) => document.path.startsWith('documents/note/'));

export async function run({ instance, page, record, waitFor }) {
  const by = (id) => page.getByTestId(id);
  const catalog = await instance.catalog();
  const video = catalog.youtube.channels.find((source) => source.handle === 'verify-d').videos[0];
  const id = `youtube:${video.id}`;
  await collect(instance, `https://www.youtube.com/watch?v=${video.id}`);
  await idle(instance);
  const vaultRoot = (await instance.state()).vault.path;
  const file = path.join(vaultRoot, 'documents', 'youtube', `${video.id}.md`);
  const collected = await readFile(file, 'utf8');
  const fence = collected.indexOf('\n---\n') + 5;
  await writeText(file, `${collected.slice(0, fence)}\n${BODY}`);
  const frontmatterOf = (text) => text.slice(0, text.indexOf('\n---\n') + 5);
  const bodyOf = (text) => text.slice(text.indexOf('\n---\n') + 5);
  const withoutUpdatedAt = (text) => text.split('\n').filter((line) => !line.startsWith('  updated_at: ')).join('\n');
  const stored = () => readFile(file, 'utf8');
  const dirty = async () => await by('reader').getAttribute('data-dirty') === 'true';
  const editorText = () => by('reader-body').innerText();
  const paragraph = (text) => page.locator('[data-testid="reader-body"] p', { hasText: text });
  const typeAtEnd = async (text, words) => {
    await paragraph(text).click();
    await page.keyboard.press(LINE_END);
    await page.keyboard.type(words);
  };
  const open = async (shown = 'Last paragraph') => {
    await page.goto(`${instance.url}/documents/${encodeURIComponent(id)}`);
    await paragraph(shown).waitFor();
  };

  await open();

  await record.scenario('EDIT-1', '打字後出現捨棄與儲存，⌘S 儲存後重新載入看到新內容，未編輯的段落不變', async ({ expect, themed }) => {
    const before = await stored();
    const clean = { save: await by('reader-save').count(), status: await by('reader-status').count(), source: await by('reader-source-link').count(), remove: await by('reader-delete').count() };
    expect(JSON.stringify(clean) === JSON.stringify({ save: 0, status: 1, source: 1, remove: 1 }), '沒有修改時是發布、開啟原始來源與刪除',
      { id: 'edit.clean.actions', expected: { save: 0, status: 1, source: 1, remove: 1 }, actual: clean });
    await typeAtEnd('potions', ' 新增的字');
    await waitFor(dirty, 'reader is dirty after typing');
    const editing = { save: await by('reader-save').count(), discard: await by('reader-discard').count(), status: await by('reader-status').count(),
      source: await by('reader-source-link').count(), remove: await by('reader-delete').count() };
    expect(JSON.stringify(editing) === JSON.stringify({ save: 1, discard: 1, status: 0, source: 0, remove: 0 }), '有修改時按鈕列換成捨棄修改與儲存',
      { id: 'edit.dirty.actions', expected: { save: 1, discard: 1, status: 0, source: 0, remove: 0 }, actual: editing });
    await themed('dirty');
    await page.keyboard.press('ControlOrMeta+s');
    await waitFor(async () => !(await dirty()) && await by('reader-status').count() === 1, 'saved with ⌘S');
    const after = await stored();
    const expectedBody = bodyOf(before).replace("potions class.", "potions class. 新增的字");
    expect(bodyOf(after) === expectedBody, '只有編輯的段落改變，跳脫字元、表格、程式碼區塊、HTML 與清單照抄原檔',
      { id: 'edit.save.blocks', expected: expectedBody, actual: bodyOf(after) });
    expect(withoutUpdatedAt(frontmatterOf(after)) === withoutUpdatedAt(frontmatterOf(before)) && /\n {2}updated_at: /u.test(frontmatterOf(after)),
      'frontmatter 只多了修改時間', { id: 'edit.save.frontmatter', expected: 'only updated_at', actual: frontmatterOf(after) });
    const found = await waitFor(async () => {
      const result = await instance.api(`/api/search?q=${encodeURIComponent('新增的字')}`);
      return result.hits.some((hit) => hit.id === id) ? result.hits.map((hit) => hit.id) : null;
    }, 'search finds the saved text');
    expect(found.includes(id), '搜尋找得到儲存的新內容', { id: 'edit.save.search', expected: id, actual: found });
    await page.reload();
    await paragraph('新增的字').waitFor();
    const reloaded = await editorText();
    expect(reloaded.includes('新增的字'), '重新載入後看到新內容', { id: 'edit.save.reload', expected: '新增的字', actual: reloaded.slice(0, 120) });
  });

  await record.scenario('EDIT-2', '工具列套用 H2、項目符號清單與粗體，存檔後 Vault 是對應的 Markdown', async ({ expect, shot }) => {
    const pressed = (action) => by(`format-${action}`).getAttribute('aria-pressed');
    await typeAtEnd('Last paragraph', '');
    await page.keyboard.press('Enter');
    await page.keyboard.type('小標題');
    await by('format-h2').click();
    await waitFor(async () => await pressed('h2') === 'true', 'H2 is active at the cursor');
    const heading = { h2: await pressed('h2'), paragraph: await pressed('paragraph') };
    await page.keyboard.press(LINE_END);
    await page.keyboard.press('Enter');
    await page.keyboard.type('項目');
    await by('format-bullet').click();
    await waitFor(async () => await pressed('bullet') === 'true', 'bullet list is active at the cursor');
    await page.keyboard.press(LINE_END);
    await by('format-bold').click();
    await page.keyboard.type('粗字');
    await waitFor(async () => await pressed('bold') === 'true', 'bold is active at the cursor');
    const active = { ...heading, bullet: await pressed('bullet'), bold: await pressed('bold') };
    expect(JSON.stringify(active) === JSON.stringify({ h2: 'true', paragraph: 'false', bullet: 'true', bold: 'true' }), '游標所在處的格式在工具列標示',
      { id: 'edit.toolbar.active', expected: { h2: 'true', paragraph: 'false', bullet: 'true', bold: 'true' }, actual: active });
    await shot('toolbar');
    await by('reader-save').click();
    await waitFor(async () => !(await dirty()), 'saved from the button');
    const body = bodyOf(await stored());
    const markdown = { heading: body.includes('\n## 小標題\n'), list: /\n[*-] 項目\*\*粗字\*\*\n/u.test(body), kept: body.includes('|:-|-:|\n| a | 1 |') && body.includes('~~~js\n') };
    expect(markdown.heading && markdown.list && markdown.kept, 'Vault 檔案是 ## 標題、清單與 ** 粗體，其他區塊不變',
      { id: 'edit.toolbar.file', expected: { heading: true, list: true, kept: true }, actual: { ...markdown, tail: body.slice(-80) } });
  });

  await record.scenario('EDIT-3', '捨棄修改回到儲存的內容', async ({ expect, shot }) => {
    const before = await stored();
    const savedTitle = await by('reader-title-input').inputValue();
    await by('reader-title-input').fill(`${savedTitle} 改標題`);
    await typeAtEnd('potions', ' 捨棄的字');
    await waitFor(dirty, 'dirty before discarding');
    await shot('before-discard');
    await by('reader-discard').click();
    await waitFor(async () => !(await dirty()), 'clean after discarding');
    const discarded = { title: await by('reader-title-input').inputValue(), body: (await editorText()).includes('捨棄的字'), file: (await stored()) === before };
    expect(discarded.title === savedTitle && !discarded.body && discarded.file, '標題與內文回到儲存的內容，檔案沒有改變',
      { id: 'edit.discard', expected: { title: savedTitle, body: false, file: true }, actual: discarded });
  });

  await record.scenario('EDIT-4', '有修改時離開先確認：取消留下、捨棄修改離開、儲存後離開', async ({ expect, shot }) => {
    const before = await stored();
    await typeAtEnd('potions', ' 離開前的字');
    await waitFor(dirty, 'dirty before leaving');
    await by('reader-back').click();
    await by('confirm-leave').waitFor();
    await shot('leave-confirm');
    await by('leave-cancel').click();
    await by('confirm-leave').waitFor({ state: 'detached' });
    const stayed = { reader: await by('page-reader').count(), dirty: await dirty(), text: (await editorText()).includes('離開前的字') };
    expect(stayed.reader === 1 && stayed.dirty && stayed.text, '取消：留在閱讀頁，修改還在', { id: 'edit.leave.cancel', expected: { reader: 1, dirty: true, text: true }, actual: stayed });

    await by('nav-documents').click();
    await by('confirm-leave').waitFor();
    await by('leave-discard').click();
    await by('page-documents').waitFor();
    const discarded = (await stored()) === before;
    expect(discarded, '從側欄離開時捨棄修改：到文件頁，檔案沒有改變', { id: 'edit.leave.discard', expected: true, actual: discarded });

    await open();
    await typeAtEnd('potions', ' 離開時儲存');
    await waitFor(dirty, 'dirty before leaving again');
    await by('reader-back').click();
    await by('confirm-leave').waitFor();
    await by('leave-save').click();
    await by('page-documents').waitFor();
    const saved = bodyOf(await stored()).includes('離開時儲存');
    expect(saved, '離開時儲存：到文件頁，檔案有修改', { id: 'edit.leave.save', expected: true, actual: saved });
  });

  await record.scenario('EDIT-5', '編輯中文件被別處修改：拒絕覆蓋，捨棄後同步最新版本', async ({ expect, shot }) => {
    await open();
    await typeAtEnd('potions', ' 畫面上的修改');
    await waitFor(dirty, 'dirty before the other change');
    const { document } = await instance.api(`/api/documents/${encodeURIComponent(id)}`);
    await instance.api(`/api/documents/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ bodyMarkdown: 'Agent 寫入的版本。\n', revision: document.revision }) });
    const written = await stored();
    await by('reader-save').click();
    await by('reader-save-problem').waitFor();
    await shot('changed-elsewhere');
    const kept = { dirty: await dirty(), text: (await editorText()).includes('畫面上的修改'), file: (await stored()) === written && bodyOf(written).includes('Agent 寫入的版本。') };
    expect(kept.dirty && kept.text && kept.file, '顯示錯誤，編輯區保留修改，檔案是別處寫入的版本',
      { id: 'edit.conflict', expected: { dirty: true, text: true, file: true }, actual: kept });
    await by('reader-discard').click();
    await paragraph('Agent 寫入的版本').waitFor();
    const shown = await editorText();
    expect(shown.includes('Agent 寫入的版本') && !shown.includes('畫面上的修改'), '捨棄後顯示別處寫入的版本',
      { id: 'edit.conflict.discard', expected: 'Agent 寫入的版本', actual: shown.slice(0, 80) });
  });

  await record.scenario('EDIT-7', '內文連結：一般點擊留在編輯，⌘／Ctrl＋點擊交給瀏覽器開啟', async ({ expect, shot }) => {
    const linked = catalog.youtube.channels.find((source) => source.handle === 'verify-d').videos[1];
    const linkedId = `youtube:${linked.id}`;
    const target = 'https://example.com/report?id=7';
    await collect(instance, `https://www.youtube.com/watch?v=${linked.id}`);
    await idle(instance);
    const linkedFile = path.join(vaultRoot, 'documents', 'youtube', `${linked.id}.md`);
    const text = await readFile(linkedFile, 'utf8');
    await writeText(linkedFile, `${frontmatterOf(text)}\n這一段有一個[報告連結](${target})，以及後面的文字。\n`);
    await page.goto(`${instance.url}/documents/${encodeURIComponent(linkedId)}`);
    const link = page.locator('[data-testid="reader-body"] a', { hasText: '報告連結' });
    await link.waitFor();
    await page.evaluate(() => {
      window.__opened = [];
      window.open = (...args) => { window.__opened.push(args); return null; };
    });
    const opened = () => page.evaluate(() => window.__opened);
    const before = page.url();
    await link.click();
    const plain = { opened: await opened(), url: page.url(), focusInBody: await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'reader-body') };
    expect(plain.opened.length === 0 && plain.url === before && plain.focusInBody, '一般點擊不開啟連結，游標留在內文',
      { id: 'reader.link.plain-click', expected: { opened: [], url: before, focusInBody: true }, actual: plain });
    await link.click({ modifiers: ['ControlOrMeta'] });
    const withModifier = await opened();
    expect(JSON.stringify(withModifier) === JSON.stringify([[target, '_blank', 'noopener']]), '⌘／Ctrl＋點擊以網址呼叫 window.open',
      { id: 'reader.link.modifier-click', expected: [[target, '_blank', 'noopener']], actual: withModifier });
    await shot('reader-link');
  });

  const openDocuments = async () => {
    await page.goto(`${instance.url}/documents`);
    await by('documents-status-draft').waitFor();
  };
  const startNote = async () => {
    await by('add-document').click();
    await by('add-item-note').click();
    await page.locator('[data-testid="reader"][data-new-note="true"] [data-testid="reader-body"]').waitFor();
  };
  const typeNote = async (heading, text) => {
    await by('reader-title-input').fill(heading);
    await by('reader-body').click();
    await page.keyboard.type(text);
  };

  await record.scenario('NOTE-1', '空白筆記存前不建檔，首次存成草稿後轉為閱讀頁', async ({ expect, themed }) => {
    await openDocuments();
    const statusCounts = async () => (await instance.api('/api/documents')).statusCounts;
    const before = { api: await statusCounts(), notes: noteFiles(await instance.state()).length };

    await startNote();
    const blank = {
      title: await by('reader-title-input').inputValue(),
      path: new URL(page.url()).pathname,
      save: await by('reader-save').isEnabled(),
      saveStatus: await by('reader-save').getAttribute('data-status'),
      publishStatus: await by('reader-publish').getAttribute('data-status'),
      nav: await by('nav-documents').getAttribute('aria-current'),
    };
    const expectedBlank = { title: '', path: '/documents/new', save: false, saveStatus: 'draft', publishStatus: 'published', nav: 'page' };
    expect(JSON.stringify(blank) === JSON.stringify(expectedBlank), '空白筆記頁標題空白時不能存，按鈕是存成草稿與發布',
      { id: 'note.new.blank', expected: expectedBlank, actual: blank });
    await typeNote('驗收筆記', '筆記的第一段');
    await waitFor(async () => await by('reader-save').isEnabled(), 'save is enabled once the title has text');
    await themed('new-note');
    const unsaved = noteFiles(await instance.state()).length;
    expect(unsaved === before.notes, '存檔之前 Vault 沒有筆記檔', { id: 'note.new.nothing-yet', expected: before.notes, actual: unsaved });

    await by('reader-save').click();
    await page.waitForURL((url) => url.pathname.startsWith('/documents/note%3A'));
    const noteId = decodeURIComponent(new URL(page.url()).pathname.slice('/documents/'.length));
    await page.locator('[data-testid="reader"]:not([data-new-note]) [data-testid="reader-status"]').waitFor();
    const state = await instance.state();
    const files = noteFiles(state);
    const saved = {
      files: files.length,
      id: files[0]?.frontmatter?.collector?.id,
      status: files[0]?.frontmatter?.status,
      resource: files[0]?.frontmatter?.resource ?? null,
      inVault: vaultIds(state).includes(noteId),
    };
    expect(JSON.stringify(saved) === JSON.stringify({ files: before.notes + 1, id: noteId, status: 'draft', resource: null, inVault: true }),
      'Vault 多一份草稿筆記，沒有來源網址', { id: 'note.save-draft.vault', expected: { files: before.notes + 1, id: noteId, status: 'draft', resource: null }, actual: saved });
    const counts = await statusCounts();
    expect(counts.draft === before.api.draft + 1 && counts.published === before.api.published, 'API 的草稿數加一，正式數不變',
      { id: 'note.save-draft.counts', expected: { draft: before.api.draft + 1, published: before.api.published }, actual: counts });
    await themed('saved-draft');
  });

  await record.scenario('NOTE-4', '新筆記捨棄或沒寫直接離開不留下空檔', async ({ expect, shot }) => {
    const total = (await instance.api('/api/documents')).total;
    const notes = noteFiles(await instance.state()).length;
    await openDocuments();
    await startNote();
    await typeNote('不要的筆記', '不會存下來');
    await waitFor(dirty, 'dirty after typing a new note');
    await by('reader-back').click();
    await by('confirm-leave').waitFor();
    await shot('leave-new-note');
    const leaveSave = await by('leave-save').getAttribute('data-status');
    await by('leave-discard').click();
    await by('page-documents').waitFor();

    await startNote();
    await by('reader-back').click();
    await by('page-documents').waitFor();
    const asked = await by('confirm-leave').count();

    const after = { total: (await instance.api('/api/documents')).total, notes: noteFiles(await instance.state()).length, leaveSave, asked };
    expect(JSON.stringify(after) === JSON.stringify({ total, notes, leaveSave: 'draft', asked: 0 }), '捨棄與沒寫就離開後，文件數與 Vault 的筆記檔數不變',
      { id: 'note.leave.nothing-left', expected: { total, notes, leaveSave: 'draft', asked: 0 }, actual: after });
  });
}
