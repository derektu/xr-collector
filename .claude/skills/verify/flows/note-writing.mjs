// Writing a note from the Documents page, from the add menu to the file in the Vault: 寫筆記 opens an
// empty note page that creates nothing until the first save, saving as a draft creates one draft note
// and turns the page into its reader, reopening it later reads the current version, publishing an edit writes the content and the published status
// together, and leaving a typed note through 捨棄, or an untouched one, leaves no document. Without it a
// user's note is lost or saved with the wrong status, or an abandoned note page leaves an empty document.
// The button rules are in tests/transport/web/documents/save-actions.test.ts, and the API's single write
// of content and status in tests/transport/server/routes/documents.edit.test.ts; this flow proves the
// Documents page, the Reader, the editor and the server composing them.
import { collect, idle } from '../scripts/lib/seed.mjs';
import { vaultIds } from './lib/document-ids.mjs';

export const name = 'note-writing';
export const title = '寫筆記：新增選單開空白筆記、存成草稿、發布、捨棄與沒寫就離開';
export const covers = ['note-write'];

const noteFiles = (state) => (state.vault.documents ?? []).filter((document) => document.path.startsWith('documents/note/'));

const LINE_END = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';

export async function run({ instance, page, record, waitFor }) {
  const by = (id) => page.getByTestId(id);
  const catalog = await instance.catalog();
  const video = catalog.youtube.channels.find((source) => source.handle === 'verify-d').videos[0];
  await collect(instance, `https://www.youtube.com/watch?v=${video.id}`);
  await idle(instance);
  const draftCount = async () => Number(await by('documents-status-draft').locator('.count').innerText());
  const statusCounts = async () => (await instance.api('/api/documents')).statusCounts;
  const dirty = async () => await by('reader').getAttribute('data-dirty') === 'true';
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

  await openDocuments();
  const before = { drafts: await draftCount(), api: await statusCounts(), notes: noteFiles(await instance.state()).length };
  let noteId = null;

  await record.scenario('NOTE-1', '寫筆記開空白筆記頁，沒存之前不建立文件；存成草稿建立一份草稿，頁面變成它的閱讀頁', async ({ expect, themed }) => {
    await startNote();
    const blank = { title: await by('reader-title-input').inputValue(), path: new URL(page.url()).pathname, save: await by('reader-save').isEnabled(),
      saveStatus: await by('reader-save').getAttribute('data-status'), publishStatus: await by('reader-publish').getAttribute('data-status'),
      nav: await by('nav-documents').getAttribute('aria-current') };
    const expectedBlank = { title: '', path: '/documents/new', save: false, saveStatus: 'draft', publishStatus: 'published', nav: 'page' };
    expect(JSON.stringify(blank) === JSON.stringify(expectedBlank), '空白筆記頁屬於文件頁：標題空白時不能存，按鈕是存成草稿與發布',
      { id: 'note.new.blank', expected: expectedBlank, actual: blank });
    await typeNote('驗收筆記', '筆記的第一段');
    await waitFor(async () => await by('reader-save').isEnabled(), 'save is enabled once the title has text');
    await themed('new-note');
    const unsaved = noteFiles(await instance.state()).length;
    expect(unsaved === before.notes, '存檔之前 Vault 沒有筆記檔', { id: 'note.new.nothing-yet', expected: before.notes, actual: unsaved });

    await by('reader-save').click();
    await page.waitForURL((url) => url.pathname.startsWith('/documents/note%3A'));
    noteId = decodeURIComponent(new URL(page.url()).pathname.slice('/documents/'.length));
    await page.locator('[data-testid="reader"]:not([data-new-note]) [data-testid="reader-status"]').waitFor();
    const state = await instance.state();
    const files = noteFiles(state);
    const saved = { files: files.length, id: files[0]?.frontmatter?.collector?.id, status: files[0]?.frontmatter?.status, resource: files[0]?.frontmatter?.resource ?? null,
      inVault: vaultIds(state).includes(noteId) };
    expect(JSON.stringify(saved) === JSON.stringify({ files: before.notes + 1, id: noteId, status: 'draft', resource: null, inVault: true }),
      'Vault 多一份草稿筆記，沒有來源網址', { id: 'note.save-draft.vault', expected: { files: before.notes + 1, id: noteId, status: 'draft', resource: null }, actual: saved });
    const counts = await statusCounts();
    expect(counts.draft === before.api.draft + 1 && counts.published === before.api.published, 'API 的草稿數加一，正式數不變',
      { id: 'note.save-draft.counts', expected: { draft: before.api.draft + 1, published: before.api.published }, actual: counts });
    await themed('saved-draft');
  });

  await record.scenario('NOTE-2', '返回文件頁，列表的草稿數加一', async ({ expect }) => {
    await by('reader-back').click();
    await by('page-documents').waitFor();
    await waitFor(async () => await draftCount() === before.drafts + 1, 'the draft count shows the new note');
    const shown = await draftCount();
    expect(shown === before.drafts + 1, '列表的草稿數加一', { id: 'note.list.drafts', expected: before.drafts + 1, actual: shown });
  });

  await record.scenario('NOTE-3', '從列表再開這份筆記讀的是目前版本；草稿改了內容按發布：內容與正式狀態一起寫入', async ({ expect, shot }) => {
    const documentPath = `/api/documents/${encodeURIComponent(noteId)}`;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route((url) => url.pathname === documentPath, async (route) => {
      if (route.request().method() === 'GET') await held;
      await route.continue();
    });
    await page.locator(`a[href="/documents/${encodeURIComponent(noteId)}"]`).click();
    await by('page-reader').waitFor();
    const whileReading = await by('reader-title-input').count();
    release();
    await page.unroute((url) => url.pathname === documentPath);
    expect(whileReading === 0, '再次開啟時等讀到目前版本才顯示編輯區，不沿用建立當下的內容',
      { id: 'note.reopen.reads-current', expected: 0, actual: whileReading });
    await by('reader-body').locator('p', { hasText: '筆記的第一段' }).click();
    await page.keyboard.press(LINE_END);
    await page.keyboard.type(' 發布前補上的字');
    await waitFor(dirty, 'dirty after typing in the draft');
    const buttons = { discard: await by('reader-discard').count(), save: await by('reader-save').getAttribute('data-status'),
      publish: await by('reader-publish').getAttribute('data-status'), status: await by('reader-status').count() };
    expect(JSON.stringify(buttons) === JSON.stringify({ discard: 1, save: 'draft', publish: 'published', status: 0 }), '草稿改了內容：捨棄修改、存成草稿、發布',
      { id: 'note.draft-dirty.buttons', expected: { discard: 1, save: 'draft', publish: 'published', status: 0 }, actual: buttons });
    await shot('draft-dirty');
    await by('reader-publish').click();
    await waitFor(async () => !(await dirty()) && await by('reader-draft-chip').count() === 0, 'published from the reader');
    const { document } = await instance.api(`/api/documents/${encodeURIComponent(noteId)}`);
    const file = noteFiles(await instance.state())[0];
    const published = { api: document.status, body: document.bodyMarkdown.includes('發布前補上的字'), vault: file?.frontmatter?.status };
    expect(JSON.stringify(published) === JSON.stringify({ api: 'published', body: true, vault: 'published' }), 'API 與 Vault 是正式，內容有補上的字',
      { id: 'note.publish.written', expected: { api: 'published', body: true, vault: 'published' }, actual: published });
  });

  await record.scenario('NOTE-4', '另寫一份筆記不存就離開，選捨棄；沒寫就離開不詢問；兩者都不留下文件', async ({ expect, shot }) => {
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
