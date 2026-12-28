// Editing a document in the Reader, from typing to the file in the Vault: typing swaps the actions
// for discard and save, ⌘S saves and a reload shows the edit, the paragraphs the user did not touch
// keep their bytes (a transcript's escapes, a table, a code fence, HTML), the toolbar's H2, bullet
// list and bold reach the file as Markdown, discarding restores the saved text, leaving with unsaved
// edits asks first and each answer does what it says, an edit made elsewhere meanwhile is not
// overwritten, title text typed while a save is on its way stays unsaved, and leaving asks only while
// there is something left to save. Without it a user's edit does not reach the file, a save rewrites the whole document,
// a discard leaves part of the edit, leaving drops an edit without asking, or a save from the screen
// overwrites what an Agent wrote. The block-keeping rule and the API's checks are in
// tests/domain/vault/documents/markdown-blocks.test.ts and tests/transport/server/routes/documents.edit.test.ts;
// this flow proves the editor, the Reader and the server composing them. Links in the body: a plain click
// keeps editing and ⌘ or Ctrl with a click hands the address to window.open, which the desktop app passes
// to the system browser; which clicks open is in tests/transport/web/documents/link-opening.test.ts.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { collect, idle } from '../scripts/lib/seed.mjs';
import { writeText } from './lib/files.mjs';

export const name = 'document-editing';
export const title = '閱讀頁編輯：儲存、未編輯段落不變、工具列格式、捨棄、離開確認、別處修改';
export const covers = ['reader-edit', 'reader-links'];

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

  await record.scenario('EDIT-5', '編輯中或切狀態時文件被別處或外部直接改檔：拒絕覆蓋並可透過捨棄或重試恢復', async ({ expect, shot }) => {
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

    await typeAtEnd('Agent 寫入的版本', ' 外部衝突前打的字');
    await waitFor(dirty, 'dirty before external disk edit');
    const externalEdit = (await stored()).replace('Agent 寫入的版本。', '外部直接改寫的版本。');
    await writeText(file, externalEdit);
    await by('reader-save').click();
    await by('reader-save-problem').waitFor();
    const afterExternalSave = { dirty: await dirty(), text: (await editorText()).includes('外部衝突前打的字'), file: (await stored()) === externalEdit };
    expect(afterExternalSave.dirty && afterExternalSave.text && afterExternalSave.file, '外部直接改檔無變動通知時，儲存仍回衝突並保留雙方內容',
      { id: 'edit.external-conflict.save', expected: { dirty: true, text: true, file: true }, actual: afterExternalSave });
    await by('reader-discard').click();
    await paragraph('外部直接改寫的版本').waitFor();
    await typeAtEnd('外部直接改寫的版本', ' 恢復後再存');
    await waitFor(dirty, 'dirty after editing recovered external version');
    await by('reader-save').click();
    await waitFor(async () => !(await dirty()) && await by('reader-status').count() === 1, 'saved after recovering from external edit');
    const recoveredFile = await stored();
    expect(bodyOf(recoveredFile).includes('外部直接改寫的版本。 恢復後再存'), '捨棄載入磁碟最新版後再編輯可成功儲存',
      { id: 'edit.external-conflict.recover-save', expected: '外部直接改寫的版本。 恢復後再存', actual: bodyOf(recoveredFile) });

    const externalForStatus = recoveredFile.replace('外部直接改寫的版本。 恢復後再存', '外部改寫後切狀態。');
    await writeText(file, externalForStatus);
    await by('reader-status').click();
    await by('reader-status-problem').waitFor();
    await paragraph('外部改寫後切狀態').waitFor();
    const statusConflict = { file: (await stored()) === externalForStatus, editorSynced: (await editorText()).includes('外部改寫後切狀態。') };
    expect(statusConflict.file && statusConflict.editorSynced, '外部直接改檔後切換狀態顯示衝突、保留原檔並同步最新內容',
      { id: 'edit.external-conflict.status', expected: { file: true, editorSynced: true }, actual: statusConflict });
    await by('reader-status').click();
    await waitFor(async () => await by('reader-draft-chip').count() === 1 && await by('reader-status-problem').count() === 0, 'status toggled after conflict sync');
    const draftedExternal = await stored();
    expect(draftedExternal.includes('\nstatus: draft\n') && bodyOf(draftedExternal).includes('外部改寫後切狀態。'), '同步後再次切換狀態成功且保留外部修改內容',
      { id: 'edit.external-conflict.recover-status', expected: { status: 'draft', body: '外部改寫後切狀態。' }, actual: draftedExternal });
    await by('reader-status').click();
    await waitFor(async () => await by('reader-draft-chip').count() === 0, 'restored published status for next scenario');
  });

  await record.scenario('EDIT-6', '儲存途中再改的標題保留為未儲存；確認框開著時存好後「儲存」直接離開；編輯中文件被刪除時離開不再詢問', async ({ expect, shot }) => {
    await open('外部改寫後切狀態');
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const documentPath = `/api/documents/${encodeURIComponent(id)}`;
    await page.route((url) => url.pathname === documentPath, async (route) => {
      if (route.request().method() === 'PATCH') await held;
      await route.continue();
    });
    const title = by('reader-title-input');
    await title.fill('送出的標題');
    await waitFor(dirty, 'dirty after editing the title');
    await by('reader-save').click();
    await title.press(LINE_END);
    await page.keyboard.type(' 之後打的字');
    release();
    await waitFor(async () => (await stored()).includes('\ntitle: 送出的標題\n') && await by('reader-save').isEnabled(), 'the held save finished');
    await page.unroute((url) => url.pathname === documentPath);
    const typedAfter = { title: await title.inputValue(), dirty: await dirty() };
    expect(typedAfter.title === '送出的標題 之後打的字' && typedAfter.dirty, '儲存途中再打的字留在標題，仍是未儲存',
      { id: 'edit.title.in-flight', expected: { title: '送出的標題 之後打的字', dirty: true }, actual: typedAfter });

    await by('reader-back').click();
    await by('confirm-leave').waitFor();
    await page.keyboard.press('ControlOrMeta+s');
    await waitFor(async () => (await stored()).includes('\ntitle: 送出的標題 之後打的字\n'), 'saved with ⌘S while the dialog is open');
    await by('leave-save').click();
    await by('page-documents').waitFor();
    const left = await by('page-documents').count();
    expect(left === 1, '存好之後按「儲存」直接離開', { id: 'edit.leave.saved-meanwhile', expected: 1, actual: left });

    await open('外部改寫後切狀態');
    await typeAtEnd('外部改寫後切狀態', ' 刪除前的字');
    await waitFor(dirty, 'dirty before the document is deleted elsewhere');
    await instance.api(documentPath, { method: 'DELETE' });
    await by('reader-restore').waitFor();
    await shot('deleted-elsewhere');
    await by('reader-back').click();
    await by('page-trash').waitFor();
    const asked = await by('confirm-leave').count();
    expect(asked === 0, '文件在別處被刪除後，離開不再詢問', { id: 'edit.leave.deleted-elsewhere', expected: 0, actual: asked });
  });

  await record.scenario('EDIT-7', '內文連結：一般點擊留在編輯，⌘／Ctrl＋點擊交給瀏覽器開啟，停留時顯示網址', async ({ expect, themed }) => {
    const linked = catalog.youtube.channels.find((source) => source.handle === 'verify-d').videos[1];
    const linkedId = `youtube:${linked.id}`;
    const target = 'https://example.com/report?id=7';
    await collect(instance, `https://www.youtube.com/watch?v=${linked.id}`);
    await idle(instance);
    const linkedFile = path.join(vaultRoot, 'documents', 'youtube', `${linked.id}.md`);
    const text = await readFile(linkedFile, 'utf8');
    await writeText(linkedFile, `${frontmatterOf(text)}\n這一段有一個[報告連結](${target})，以及後面的文字。\n\nThe second paragraph links to [the source](https://example.org/source) as well.\n`);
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
    const selectionBefore = await page.evaluate(() => window.getSelection()?.toString());
    await link.click({ modifiers: ['ControlOrMeta'] });
    const withModifier = await opened();
    const selectionAfter = await page.evaluate(() => window.getSelection()?.toString());
    expect(selectionAfter === selectionBefore, '⌘／Ctrl＋點擊連結不改變內文的選取', { id: 'reader.link.modifier-keeps-selection', expected: selectionBefore, actual: selectionAfter });
    expect(JSON.stringify(withModifier) === JSON.stringify([[target, '_blank', 'noopener']]), '⌘／Ctrl＋點擊以網址呼叫 window.open',
      { id: 'reader.link.modifier-click', expected: [[target, '_blank', 'noopener']], actual: withModifier });
    await page.mouse.move(0, 0);
    await by('link-tip').waitFor({ state: 'detached' });
    await themed('link-rest');
    await link.hover();
    await by('link-tip').waitFor();
    const tipUrl = await by('link-tip').locator('.link-tip-url').innerText();
    expect(tipUrl === target, '停留在連結上顯示完整網址', { id: 'reader.link.hover-url', expected: target, actual: tipUrl });
    await themed('link-hover');
    await page.keyboard.type('x');
    const afterTyping = await by('link-tip').count();
    expect(afterTyping === 0, '打字時網址卡片消失', { id: 'reader.link.hover-hides-on-typing', expected: 0, actual: afterTyping });
  });
}
