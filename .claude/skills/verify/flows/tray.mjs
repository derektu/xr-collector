// Broken, the macOS menu bar item or Windows notification area icon misreports app state, closing
// the window stops background collection or the Agent API, native Vault Finder/dialog IPC wiring
// fails, tray navigation reloads the page, a second launch spawns a second runtime, quitting
// mid-check leaves processes behind or drops interrupted work, or auto-paused notifications fail
// to surface in the tray and route clicks to the source detail.
// With the window hidden, showing and hiding are judged by the app's own record; with --visible
// the window on screen must agree. The flow serves its own RSS feeds on the run's feeds port and
// holds answers on `/feed.xml` to keep a check running for as long as a scenario needs.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  activateNotification, clickTray, closeWindow, leftBehind, notifications, shownIn, stubDialogs, trayMenu, trayShown, windowState,
} from '../scripts/lib/electron.mjs';
import { WINDOWS } from '../scripts/lib/platform.mjs';
import { idle as waitIdle, subscribe } from '../scripts/lib/seed.mjs';
import { writeJson } from './lib/files.mjs';

export const name = 'tray';
export const title = '選單列／系統匣、視窗生命週期、原生對話框與自動暫停通知';
export const covers = [
  'tray-menu',
  'tray-hide',
  'tray-actions',
  'tray-open',
  'tray-hint',
  'tray-second-launch',
  'tray-quit',
  'vault-actions',
  'vault-native-dialogs',
  'notification-actionable',
  'notification-click',
];
export const desktop = true;
export const visibleScenarios = ['TRAY-D2', 'TRAY-D5', 'TRAY-D7', 'NCLICK-D1'];

const ACTIONS = ['open', 'check_now', 'toggle_auto_check', 'jobs', 'activity', 'check_app_update', 'quit'];
const PAUSED_AT = '2026-10-28T01:00:00.000Z';
const actions = (menu) => menu.items.filter((item) => item.kind === 'action').map((item) => item.action);
const autoCheck = (menu) => menu.items.find((item) => item.action === 'toggle_auto_check')?.checked;
const target = (vaultId, subscriptionId) => ({ vaultId, sourceType: 'rss', subscriptionId });
const eventId = (vaultId, subscriptionId) => createHash('sha256')
  .update(JSON.stringify([vaultId, 'rss', subscriptionId, PAUSED_AT])).digest('hex');

/**
 * Local RSS feeds for the run: `/feed.xml` serves articles added via `add()` and pauses requests
 * while `hold()` is active; `/notify-a.xml` and `/notify-b.xml` answer immediately for auto-pause
 * notification checks.
 */
async function serveFeed(port) {
  const feed = { articles: [] };
  let gate = null;
  let waiting = 0;
  const xml = () => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>【合成】選單列測試</title><link>http://127.0.0.1:${port}/</link>${
    feed.articles.map((article) => `<item><title>${article.title}</title><link>http://127.0.0.1:${port}/a/${article.id}</link><guid>tray-${article.id}</guid><pubDate>${article.published.toUTCString()}</pubDate><description>${article.title} 的內容。</description></item>`).join('')
  }</channel></rss>`;
  const notifyXml = (suffix) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>【合成】通知 ${suffix}</title>`
    + `<link>http://127.0.0.1:${port}/${suffix}</link><item><title>【合成】通知文章 ${suffix}</title>`
    + `<link>http://127.0.0.1:${port}/${suffix}/1</link><guid>notification-${suffix}</guid>`
    + `<pubDate>${new Date(Date.now() - 60_000).toUTCString()}</pubDate><description>通知驗收內容。</description></item></channel></rss>`;
  const server = createServer(async (request, response) => {
    if (request.url?.includes('/notify-a.xml') || request.url?.includes('/notify-b.xml')) {
      const suffix = request.url.includes('/notify-b.xml') ? 'B' : 'A';
      response.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' }).end(notifyXml(suffix));
      return;
    }
    if (gate) {
      waiting += 1;
      await gate.promise;
      waiting -= 1;
    }
    if (!response.destroyed) response.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' }).end(xml());
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${port}/feed.xml`,
    notifyUrls: [`http://127.0.0.1:${port}/notify-a.xml`, `http://127.0.0.1:${port}/notify-b.xml`],
    add(count) {
      for (let index = 0; index < count; index += 1) {
        const id = feed.articles.length + 1;
        feed.articles.push({ id, title: `【合成】選單列文章 ${id}`, published: new Date(Date.now() - 60_000) });
      }
    },
    hold() { if (!gate) { let open; gate = { promise: new Promise((resolve) => { open = resolve; }) }; gate.open = open; } },
    release() { gate?.open(); gate = null; },
    get waiting() { return waiting; },
    close: () => new Promise((resolve) => { gate?.open(); server.closeAllConnections(); server.close(resolve); }),
  };
}

export async function run({ instance, record, waitFor, visible }) {
  const feed = await serveFeed(instance.ports.feeds);
  const page = () => instance.window;
  const documentsTotal = async () => (await instance.api('/api/documents?limit=1')).total;
  const isIdle = async () => {
    const overview = (await instance.api('/api/jobs/overview')).overview;
    return overview.running.length === 0 && overview.queued.length === 0;
  };
  const menu = () => trayMenu(instance.app);
  const shown = async () => shownIn(await windowState(instance.app), visible);
  const instanceId = async () => (await instance.api('/api/health')).runtime?.instanceId;
  const agentHealth = async () => {
    const connection = (await instance.api('/api/device/agent/connection')).connection;
    const response = await fetch(`${connection.url}/api/health`, { headers: { authorization: `Bearer ${connection.token}` } });
    return response.ok ? (await response.json()).runtime?.instanceId ?? null : `HTTP ${response.status}`;
  };
  const scenario = (id, heading, body) => record.scenario(id, heading, async ({ expect, ...rest }) => {
    let count = 0;
    try {
      await body({ ...rest, expect: (ok, text, actual) => expect(ok, text, { id: `${id}-${++count}`, expected: text, actual }) });
    } catch (error) {
      console.log(error.stack);
      throw error;
    }
  });
  const sample = async (until, timeout) => {
    const seen = [];
    await waitFor(async () => {
      const current = await menu();
      const key = JSON.stringify({ icon: current.icon });
      if (seen.at(-1) !== key) seen.push(key);
      return until();
    }, 'the menu sampled until the condition', { timeout, interval: 250 });
    return seen.map((entry) => JSON.parse(entry));
  };

  try {
    feed.add(3);
    await instance.api('/api/subscriptions', { method: 'POST', body: JSON.stringify({ url: feed.url }) });
    await waitFor(async () => await isIdle() && await documentsTotal() === 3, 'subscribed feed collected');
    const firstId = await instanceId();

    await scenario('TRAY-D1', '閒置時的選單', async ({ expect, note, shot }) => {
      const current = await menu();
      note('menu', current);
      expect(current.icon === 'idle', '圖示為閒置', current.icon);
      expect(JSON.stringify(actions(current)) === JSON.stringify(ACTIONS), '項目依序為開啟、立即檢查、自動檢查、工作、記錄、檢查 App 更新、結束', actions(current));
      expect(autoCheck(current) === true, '自動檢查已勾選', autoCheck(current));
      await waitFor(async () => await page().getByTestId('subscription-status').first().getAttribute('data-phase') === 'scheduled',
        'source row shows its scheduled state');
      await shot('window');
    });

    await record.scenario('VAULT-D1', '桌面知識庫入口：Finder 與原生對話框接線', async ({ expect, shot }) => {
      const button = (id) => page().getByTestId(id);
      await button('nav-settings').click();
      await button('vault-reveal').waitFor();
      await instance.app.evaluate(({ dialog, shell }) => {
        globalThis.__origVaultStubs = {
          showItemInFolder: shell.showItemInFolder,
          showOpenDialog: dialog.showOpenDialog,
          showSaveDialog: dialog.showSaveDialog,
        };
        globalThis.__vaultRevealPaths = [];
        shell.showItemInFolder = (file) => { globalThis.__vaultRevealPaths.push(file); };
      });
      try {
        await button('vault-reveal').click();
        await waitFor(async () => await instance.app.evaluate(() => globalThis.__vaultRevealPaths.length) === 1, 'reveal handler');
        const revealed = await instance.app.evaluate(() => globalThis.__vaultRevealPaths);
        const vault = await instance.api('/api/vault/status');
        expect(revealed[0] === vault.vaultPath, 'Finder 入口交給原生 shell 的是目前 Vault',
          { id: 'vault.reveal', expected: vault.vaultPath, actual: revealed });
        await stubDialogs(instance.app, {});
        await button('vault-open-other').click();
        await waitFor(async () => await instance.app.evaluate(() => globalThis.__dialogCalls.length) === 1, 'open-vault dialog');
        await button('vault-import').click();
        await button('vault-export').click();
        await waitFor(async () => await instance.app.evaluate(() => globalThis.__dialogCalls.length) === 3, 'native file dialogs');
        const calls = await instance.app.evaluate(() => globalThis.__dialogCalls.map((call) => ({ kind: call.kind, defaultPath: call.options.defaultPath })));
        const kinds = calls.map((call) => call.kind);
        expect(JSON.stringify(kinds) === JSON.stringify(['open', 'open', 'save']),
          '開啟既有、匯入、匯出分別呼叫原生開啟／開啟／儲存對話框',
          { id: 'vault.dialogs.kinds', expected: ['open', 'open', 'save'], actual: calls });
        expect(calls[0].defaultPath === path.dirname(vault.vaultPath),
          '開啟既有知識庫的選擇器從目前知識庫的上一層開始',
          { id: 'vault.dialogs.defaultPath', expected: { defaultPath: path.dirname(vault.vaultPath) }, actual: calls[0] });
        const opened = await page().locator('dialog').count();
        expect(opened === 0, '取消選擇不開對話框', { id: 'vault.dialogs.cancel', expected: 0, actual: opened });
        await shot('vault-actions-desktop');
      } finally {
        await instance.app.evaluate(({ dialog, shell }) => {
          const orig = globalThis.__origVaultStubs;
          if (orig) {
            shell.showItemInFolder = orig.showItemInFolder;
            dialog.showOpenDialog = orig.showOpenDialog;
            dialog.showSaveDialog = orig.showSaveDialog;
            delete globalThis.__origVaultStubs;
          }
          delete globalThis.__vaultRevealPaths;
          delete globalThis.__dialogCalls;
        });
        await button('nav-sources').click();
        await page().getByTestId('page-sources').waitFor();
      }
    });

    await scenario('TRAY-D2', '關閉視窗：隱藏、程序與 Agent API 照常', async ({ expect, note }) => {
      await page().evaluate(() => { window.__trayFlowMarker = 'before-close'; });
      await closeWindow(instance.app);
      await waitFor(async () => await shown() === false, 'window hidden').catch(() => undefined);
      const state = await windowState(instance.app);
      note('window', state);
      expect(state.exists && shownIn(state, visible) === false, '視窗隱藏但沒有銷毀', state);
      expect(instance.app.process().exitCode === null, '程序還在', instance.app.process().exitCode);
      const agent = await agentHealth();
      expect(agent === firstId, 'Agent API /api/health 照常回應，instanceId 不變', { agent, firstId });
      const sent = await notifications(instance.app);
      note('notifications', sent);
      if (WINDOWS) expect(sent.length === 1, 'Windows 發出一次「仍在系統匣執行」通知', sent);
      else expect(sent.length === 0, 'macOS 不發通知', sent);
    });

    await scenario('TRAY-D3', '視窗隱藏時從選單立即檢查', async ({ expect, note }) => {
      feed.add(2);
      feed.hold();
      let running = null;
      try {
        await clickTray(instance.app, 'check_now');
        running = await sample(async () => feed.waiting > 0 && (await menu()).icon === 'collecting', 60_000).catch(() => null);
      } finally {
        feed.release();
      }
      expect(running !== null, '檢查時圖示為收集中', running ?? await menu());
      const sequence = await sample(async () => await documentsTotal() === 5 && await isIdle(), 60_000);
      const settled = await sample(async () => (await menu()).icon === 'idle', 10_000);
      note('sequence', [...(running ?? []), ...sequence, ...settled]);
      const last = await menu();
      expect(last.icon === 'idle' && await isIdle(), '檢查結束後回到閒置', last.icon);
      expect(await documentsTotal() === 5, '文件由 3 份變成 5 份', await documentsTotal());
      const state = await windowState(instance.app);
      expect(shownIn(state, visible) === false, '整個檢查期間視窗維持隱藏', state);
    });

    await scenario('TRAY-D9', '選單跟著別處的變動更新', async ({ expect, note }) => {
      const drawn = () => trayShown(instance.app);
      await instance.api('/api/schedule', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
      await waitFor(async () => (await drawn()).menu.icon === 'auto_check_off', 'the drawn menu shows automatic checks off');
      expect(autoCheck((await drawn()).menu) === false, '經 API 關閉自動檢查後，畫出的選單自己更新', (await drawn()).menu.icon);
      await instance.api('/api/schedule', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
      await waitFor(async () => (await drawn()).menu.icon === 'idle', 'the drawn menu shows automatic checks on');
      const total = await documentsTotal();
      feed.add(1);
      feed.hold();
      const icons = [];
      const follow = async (until) => {
        const icon = (await drawn()).menu.icon;
        if (icons.at(-1) !== icon) icons.push(icon);
        return until(icon);
      };
      try {
        await instance.api('/api/subscription-checks', { method: 'POST', body: '{}' });
        await waitFor(() => follow((icon) => feed.waiting > 0 && icon === 'collecting'), 'the drawn menu shows the check start', { interval: 100 }).catch(() => undefined);
      } finally {
        feed.release();
      }
      await waitFor(() => follow((icon) => icons.includes('collecting') && icon === 'idle'), 'the drawn menu shows the check end', { interval: 100 }).catch(() => undefined);
      note('icons', icons);
      expect(icons.includes('collecting') && icons.at(-1) === 'idle', '經 API 開始的檢查，畫出的選單顯示收集中再回到閒置', icons);
      await waitFor(async () => await documentsTotal() === total + 1 && await isIdle(), 'the check collected one document');
    });

    await scenario('TRAY-D5', '從選單開啟工作、記錄與主視窗', async ({ expect, note, shot }) => {
      const opened = async (action, pathname) => {
        await clickTray(instance.app, action);
        await waitFor(async () => {
          const state = await windowState(instance.app);
          return shownIn(state, visible) === true && new URL(state.url).pathname === pathname;
        }, `${action} shows ${pathname}`).catch(() => undefined);
        const state = await windowState(instance.app);
        note(action, state);
        return state;
      };
      const jobs = await opened('jobs', '/jobs');
      await page().getByTestId('page-jobs').waitFor();
      expect(shownIn(jobs, visible) === true && new URL(jobs.url).pathname === '/jobs', '「工作」顯示視窗並在 /jobs', jobs);
      await shot('jobs');
      await closeWindow(instance.app);
      const activity = await opened('activity', '/activity');
      expect(shownIn(activity, visible) === true && new URL(activity.url).pathname === '/activity', '「記錄」顯示視窗並在 /activity', activity);
      await shot('activity');
      await closeWindow(instance.app);
      await waitFor(async () => await shown() === false, 'window hidden');
      await clickTray(instance.app, 'open');
      await waitFor(async () => await shown() === true, 'open shows the window').catch(() => undefined);
      expect(await shown() === true, '「開啟」顯示視窗', await windowState(instance.app));
      const marker = await page().evaluate(() => window.__trayFlowMarker ?? null);
      expect(marker === 'before-close', '重新開啟沒有重新載入頁面', marker);
      expect(await instanceId() === firstId, '同一個 runtime（instanceId 不變）', await instanceId());
      const focused = (await windowState(instance.app)).focused;
      note('focusedAfterOpen', focused);
    });

    await scenario('TRAY-D7', '視窗隱藏時再啟動一次', async ({ expect, note }) => {
      await closeWindow(instance.app);
      await waitFor(async () => await shown() === false, 'window hidden');
      const beforeSecondLaunch = await instanceId();
      const code = await instance.launchAgain();
      note('secondExit', code);
      expect(code === 0, '第二次啟動交給執行中的 App 後結束', code);
      await waitFor(async () => await shown() === true, 'the running window shows').catch(() => undefined);
      expect(await shown() === true, '原本的視窗顯示出來', await windowState(instance.app));
      expect(await instanceId() === beforeSecondLaunch, '手動第二次啟動不建立第二個 runtime', await instanceId());
    });

    await scenario('TRAY-D8', '檢查中從選單結束，再啟動接續', async ({ expect, note }) => {
      const total = await documentsTotal();
      feed.add(2);
      feed.hold();
      try {
        await clickTray(instance.app, 'check_now');
        await waitFor(async () => feed.waiting > 0 && (await menu()).icon === 'collecting', 'a check runs on the held feed');
        const beforeQuit = { icon: (await menu()).icon, documents: await documentsTotal(), waiting: feed.waiting };
        note('beforeQuit', beforeQuit);
        expect(beforeQuit.documents === total && beforeQuit.waiting > 0, '結束時檢查還在進行，文件還沒增加', beforeQuit);
        await clickTray(instance.app, 'quit');
        await instance.exited();
        const leftovers = await leftBehind(instance.runDir);
        expect(leftovers.length === 0, '程序結束，沒有留下命令列含有 run 目錄的程序', leftovers);
      } finally {
        feed.release();
      }
      await instance.relaunch();
      await waitFor(async () => await documentsTotal() === total + 2 && await isIdle(), 'the interrupted check finishes after relaunch', { timeout: 90_000 });
      expect(await documentsTotal() === total + 2, `重啟後接續的檢查完成，文件由 ${total} 份變成 ${total + 2} 份`, await documentsTotal());
    });

    let ids;
    let originalVaultId;
    const subscriptionsFile = path.join(instance.vault, 'settings', 'rss-subscriptions.json');
    const markerFile = path.join(instance.vault, 'xr-collector-vault.json');

    await record.scenario('NCLICK-D0', '準備兩筆真 RSS 訂閱，再載入自動暫停 fixture', async ({ expect, note }) => {
      for (const url of feed.notifyUrls) await subscribe(instance, url);
      await waitIdle(instance);
      const subscriptions = (await instance.api('/api/subscriptions')).subscriptions.filter((entry) => entry.type === 'rss');
      const byUrl = feed.notifyUrls.map((url) => subscriptions.find((entry) => entry.url === url));
      expect(byUrl.every(Boolean), '兩筆 RSS 都經公開訂閱 API 建立',
        { id: 'fixture.subscriptions', expected: feed.notifyUrls, actual: subscriptions.map((entry) => entry.url) });
      ids = byUrl.map((entry) => entry.id);

      const stored = JSON.parse(await readFile(subscriptionsFile, 'utf8'));
      for (const row of stored.subscriptions.filter((entry) => ids.includes(entry.id))) {
        row.enabled = false;
        row.nextCheckAt = null;
        row.autoPausedAt = PAUSED_AT;
        row.checkFailures = {
          count: 5,
          since: '2026-10-26T01:00:00.000Z',
          error: { code: 'feed_not_found', message: '找不到 feed（合成通知驗收）' },
        };
      }
      await writeJson(subscriptionsFile, stored);
      originalVaultId = JSON.parse(await readFile(markerFile, 'utf8')).id;
      await writeJson(path.join(instance.profile, 'notifications.json'), { version: 1, enabled: true });
      note('fixture', { ids, originalVaultId });
      await instance.relaunch();
    });

    const d1 = visible ? 'attention 圖示、兩筆選單與隱藏／最小化後通知導頁' : 'attention 圖示、兩筆選單與隱藏後通知導頁（最小化還原只在 --visible 執行）';
    await record.scenario('NCLICK-D1', d1, async ({ expect, note, shot }) => {
      const current = await menu();
      const submenu = current.items.find((item) => item.kind === 'submenu');
      note('menu', current);
      expect(current.icon === 'attention' && submenu?.items.length === 2, '兩筆自動暫停顯示 attention 與兩個入口',
        { id: 'menu.attention', expected: { icon: 'attention', entries: 2 }, actual: { icon: current.icon, entries: submenu?.items.length ?? 0 } });

      await closeWindow(instance.app);
      await waitFor(async () => await shown() === false, 'window hidden');
      await activateNotification(instance.app, target(originalVaultId, ids[0]));
      const opened = async () => { const state = await windowState(instance.app); return shownIn(state, visible) === true && (!visible || state.focused); };
      await waitFor(opened, 'hidden window shown').catch(() => undefined);
      expect(await opened(), visible ? '點通知顯示並聚焦隱藏的視窗' : '點通知顯示隱藏的視窗',
        { id: 'click.show', expected: { shown: true, ...(visible ? { focused: true } : {}) }, actual: await windowState(instance.app) });
      await waitFor(() => page().url().endsWith(`/sources/rss/${encodeURIComponent(ids[0])}`), 'notification source route');
      await page().getByTestId('detail-problem').waitFor();
      const kind = await page().getByTestId('detail-problem').getAttribute('data-kind');
      expect(kind === 'auto_paused', '點通知顯示真詳情與自動暫停原因', { id: 'click.detail', expected: 'auto_paused', actual: kind });

      if (visible) {
        await instance.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
        await activateNotification(instance.app, target(originalVaultId, ids[0]));
        await waitFor(async () => instance.app.evaluate(({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isMinimized()), 'minimized window restored');
        expect((await windowState(instance.app)).focused, '最小化後通知 handler 還原並聚焦',
          { id: 'click.restore', expected: true, actual: await windowState(instance.app) });
      } else note('click.restore', '最小化還原與聚焦需要畫面上的視窗，以 --visible 驗證。');
      await shot('attention-notification-detail');

      await clickTray(instance.app, `subscription:${eventId(originalVaultId, ids[1])}`);
      await waitFor(() => page().url().endsWith(`/sources/rss/${encodeURIComponent(ids[1])}`), 'second menu source');
      expect(await page().getByTestId('source-detail').count() === 1, '第二筆也能從選單開詳情',
        { id: 'menu.synthetic-detail', expected: 1, actual: await page().getByTestId('source-detail').count() });
    });
  } finally {
    await feed.close();
  }
}
