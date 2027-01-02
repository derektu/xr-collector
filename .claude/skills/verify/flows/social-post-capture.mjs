// Broken, a post collected from its X or Threads page is stored with other people's replies, the wrong author or
// time, only the words before "show more", or as another post after the tab moved on; or a page without an opened
// post is taken in whole.
import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { serveSocialPages, socialPages } from './lib/social-pages.mjs';

export const name = 'social-post-capture';
export const title = '瀏覽器擴充功能：從 X 與 Threads 的貼文頁收集一則貼文';
export const covers = ['extension-send-post', 'extension-no-post'];

const EXTENSION_ID = 'idbkhhmpekinoomhidobcjhcfcaihmaf';
const SITES = ['https://x.com/*', 'https://www.threads.com/*'];

async function extensionAllowedOn(sites, instance) {
  const folder = path.join(instance.runDir, 'social-extension');
  await cp(path.join(instance.runDir, 'profile', 'extension'), folder, { recursive: true });
  const file = path.join(folder, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...manifest, host_permissions: [...manifest.host_permissions, ...sites] }));
  return folder;
}

export async function run({ instance, record }) {
  const extension = await extensionAllowedOn(SITES, instance);
  const browser = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, colorScheme: 'light', viewport: { width: 360, height: 420 },
    // Playwright turns the back/forward cache off; with it, as in everyday Chrome, a page left during a read is frozen instead of ended.
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
    args: [
      `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  try {
    await serveSocialPages(browser);
    const tab = await browser.newPage();
    const popup = await browser.newPage();
    const root = popup.locator('#popup');
    let submissions = 0;
    popup.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/posts') submissions += 1; });
    const settled = async () => {
      await popup.locator('#popup:not([data-state="checking"]):not([data-state="submitting"])').waitFor();
      return root.getAttribute('data-state');
    };
    const openPopup = async () => {
      await tab.bringToFront();
      await popup.reload();
      return settled();
    };
    const open = async ({ url }) => {
      await tab.goto(url);
      return openPopup();
    };
    const add = () => popup.locator('[data-action="add"]').click();
    const expansionAsked = () => tab.waitForFunction(() => window.pressed === true);
    const finishExpanding = () => tab.evaluate(() => window.finishExpanding());
    const stored = async () => (await instance.api(`/api/documents/${encodeURIComponent(await root.getAttribute('data-document-id'))}`)).document;
    const documentCount = async () => (await instance.api('/api/documents')).total;
    const expectStored = async (expect, { expected }, id) => {
      const document = await stored();
      const actual = Object.fromEntries(Object.keys(expected).map((key) => [key, document[key]]));
      expect(JSON.stringify(actual) === JSON.stringify(expected), '存下的文件與貼文頁一致', { id, expected, actual });
    };

    await popup.goto(`chrome-extension://${EXTENSION_ID}/popup.html`);
    await popup.locator('#connection').fill(JSON.stringify((await instance.api('/api/device/extension/connection')).connection));
    await popup.locator('[data-action="connect"]').click();
    await settled();

    await record.scenario('POST-X', 'X：連發、引用、圖片與影片存成一份，展開後才送出；一般貼文與長文章', async ({ expect, shot }) => {
      const { thread, plain, article } = socialPages.x;
      const ready = await open(thread);
      expect(ready === 'ready', '貼文頁可以加入', { id: 'post.x-ready', expected: 'ready', actual: ready });
      await shot('ready', popup);
      await add();
      await expansionAsked();
      const waiting = { state: await root.getAttribute('data-state'), documents: await documentCount() };
      expect(waiting.state === 'submitting' && waiting.documents === 0, '內文展開前不送出', { id: 'post.x-waits', actual: waiting });
      await shot('submitting', popup);
      await finishExpanding();
      const saved = await settled();
      expect(saved === 'saved', '展開後保存', { id: 'post.x-saved', expected: 'saved', actual: saved });
      await shot('saved', popup);
      await expectStored(expect, thread, 'post.x-thread');
      const readerTab = browser.waitForEvent('page');
      await popup.locator('[data-action="open"]').click();
      const reader = await readerTab;
      await reader.setViewportSize({ width: 1200, height: 900 });
      await reader.getByTestId('reader-title-input').waitFor();
      await shot('reader', reader);
      await reader.close();

      await open(thread);
      await add();
      await expansionAsked();
      await finishExpanding();
      const again = await settled();
      const count = await documentCount();
      expect(again === 'existing' && count === 1, '從同一串再送一次是同一份文件', { id: 'post.x-existing', actual: { again, count } });
      await shot('existing', popup);

      await open(plain);
      await add();
      await settled();
      await expectStored(expect, plain, 'post.x-plain');
      await open(article);
      await shot('ready-article', popup);
      await add();
      await settled();
      await expectStored(expect, article, 'post.x-article');
    });

    await record.scenario('POST-T', 'Threads：連發、引用、圖片與影片存成一份，展開後才送出；一般貼文', async ({ expect, shot }) => {
      const { thread, plain } = socialPages.threads;
      await open(thread);
      await shot('ready', popup);
      await popup.emulateMedia({ colorScheme: 'dark' });
      await openPopup();
      await shot('ready-dark', popup);
      await add();
      await expansionAsked();
      await finishExpanding();
      await settled();
      await shot('saved-dark', popup);
      await popup.emulateMedia({ colorScheme: 'light' });
      await expectStored(expect, thread, 'post.threads-thread');
      await open(plain);
      await add();
      await settled();
      await expectStored(expect, plain, 'post.threads-plain');
    });

    await record.scenario('POST-PARTIAL', '按了展開但內文沒有變長時，保存讀到的部分並標示不完整', async ({ expect, shot }) => {
      await open(socialPages.x.stuck);
      await add();
      await settled();
      await shot('saved-incomplete', popup);
      await expectStored(expect, socialPages.x.stuck, 'post.partial');
    });

    await record.scenario('POST-MOVED', '讀取途中換到另一則或離開頁面，以及貼文沒有可以保存的內容時，不送出任何東西', async ({ expect, shot }) => {
      const before = submissions;
      for (const [id, leave] of [
        ['another-post', () => tab.evaluate(() => window.openAnotherPost())],
        ['another-page', () => tab.evaluate((url) => { location.href = url; }, socialPages.x.feed.url)],
      ]) {
        await open(socialPages.x.leaving);
        await add();
        await expansionAsked();
        await leave();
        const state = await settled();
        const reason = await popup.getByRole('alert').count();
        const after = submissions;
        expect(state === 'failed' && reason === 1 && after === before, '中止並說明原因，沒有送出', { id: `post.moved-${id}`, actual: { state, reason, before, after } });
        await shot(id, popup);
      }
      await open(socialPages.x.empty);
      await add();
      const state = await settled();
      expect(state === 'failed' && submissions === before, '沒有內容的貼文不送出', { id: 'post.empty', actual: { state, before, submissions } });
      await shot('empty', popup);
    });

    await record.scenario('POST-NONE', '動態牆沒有打開的貼文，不能加入', async ({ expect, shot }) => {
      for (const [site, { feed }] of Object.entries(socialPages)) {
        const state = await open(feed);
        const buttons = await popup.locator('[data-action="add"]').count();
        expect(state === 'no_post' && buttons === 0, '顯示找不到貼文，也沒有加入按鈕', { id: `post.none-${site}`, actual: { state, buttons } });
      }
      await shot('no-post', popup);
    });
  } finally {
    await browser.close();
  }
}
