// Broken, the add menus list the wrong items, offline blocks writing a note or lets an address through, keyboard movement
// fails, or the add dialog misses the offer to switch.
import { describe, expect, it } from 'vitest';
import type { UrlRecognition } from '../../../../src/shared/sources/source-info-types.js';
import { SourceDeclarations } from '../../../../src/shared/sources/source-registry.js';
import { SOURCE_DECLARATIONS } from '../../../../src/app/plugins/declarations.js';
import {
  addAlternative,
  addDialogTitles,
  addMismatch,
  addPlaceholder,
  DOCUMENT_ADD_ITEMS,
  isUnsupportedUrl,
  menuIndexForKey,
  menuUnavailableOffline,
  recognitionIntent,
  subscriptionAddItems,
  UNSUPPORTED_URL,
  unavailableOffline,
  unsupportedText,
} from '../../../../src/transport/web/adding/add-menu.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';

function recognition(overrides: Partial<UrlRecognition>): UrlRecognition {
  return {
    status: 'ready', sourceType: 'youtube', kind: null, kindLabel: null, url: 'https://www.youtube.com/@a', target: null,
    subscription: null, settings: null, autoCollection: null, actions: [], login: null, message: null, alternative: null, ...overrides,
  };
}

describe('add menus (N75-T2)', () => {
  it('lists every item of both menus and marks the ones not supported yet', () => {
    expect(DOCUMENT_ADD_ITEMS.map((item) => [item.label, item.mode])).toEqual([['網址', 'url'], ['檔案', null], ['寫筆記', 'note']]);
    expect(subscriptionAddItems(PRODUCT_DECLARATIONS).map((item) => [item.label, item.mode])).toEqual([
      ['YouTube 頻道', 'youtube-channel'], ['RSS', 'rss-feed'], ['X 帳號', null], ['Facebook 粉專', null],
    ]);
    expect(addDialogTitles(PRODUCT_DECLARATIONS)).toEqual({ url: '加入網址', 'youtube-channel': '訂閱 YouTube 頻道', 'rss-feed': '訂閱 RSS' });
  });

  it('offline, keeps the documents menu open with only the items that need the network unavailable, and closes the subscription menu', () => {
    const unavailable = (items: typeof DOCUMENT_ADD_ITEMS, offline: boolean) => ({
      menu: menuUnavailableOffline(items, offline), items: items.filter((item) => unavailableOffline(item, offline)).map((item) => item.id),
    });
    expect(unavailable(DOCUMENT_ADD_ITEMS, true)).toEqual({ menu: false, items: ['url'] });
    expect(unavailable(DOCUMENT_ADD_ITEMS, false)).toEqual({ menu: false, items: [] });
    expect(unavailable(subscriptionAddItems(PRODUCT_DECLARATIONS), true).menu).toBe(true);
    expect(unavailable(subscriptionAddItems(PRODUCT_DECLARATIONS), false).menu).toBe(false);
  });

  it('names the unsupported dialog after its item, setting a Latin name off from the Chinese text with a space', () => {
    const dialog = (items: typeof DOCUMENT_ADD_ITEMS, id: string) => {
      const item = items.find((candidate) => candidate.id === id)!;
      return [item.dialogTitle, unsupportedText(item)];
    };
    expect(dialog(subscriptionAddItems(PRODUCT_DECLARATIONS), 'facebook')).toEqual(['訂閱 Facebook 粉專', '目前還不支援 Facebook 粉專。']);
    expect(dialog(subscriptionAddItems(PRODUCT_DECLARATIONS), 'x')).toEqual(['訂閱 X 帳號', '目前還不支援 X 帳號。']);
    expect(dialog(DOCUMENT_ADD_ITEMS, 'file')).toEqual(['加入檔案', '目前還不支援檔案。']);
  });

  it('the URL dialog uses the hint of the one type that adds single items, and a general hint once several do', () => {
    const youtube = PRODUCT_DECLARATIONS.urlCollection('youtube')!;
    const one = new SourceDeclarations(SOURCE_DECLARATIONS.filter((declaration) => declaration.id !== 'web'));
    expect(addPlaceholder(one, 'url')).toBe(youtube.prompts.itemPlaceholder);
    const several = PRODUCT_DECLARATIONS;
    expect(addPlaceholder(several, 'url')).not.toBe(youtube.prompts.itemPlaceholder);
    expect(addPlaceholder(several, 'url')).not.toBe(several.urlCollection('web')!.prompts.itemPlaceholder);
  });

  it('moves through the menu with wrapping arrows and jumps with Home and End', () => {
    expect(menuIndexForKey('ArrowDown', -1, 4)).toBe(0);
    expect(menuIndexForKey('ArrowDown', 3, 4)).toBe(0);
    expect(menuIndexForKey('ArrowUp', 0, 4)).toBe(3);
    expect(menuIndexForKey('Home', 2, 4)).toBe(0);
    expect(menuIndexForKey('End', 0, 4)).toBe(3);
    expect(menuIndexForKey('ArrowRight', 0, 4)).toBeNull();
  });
});

describe('add dialog mismatch (N75-T3)', () => {
  const channel = recognition({ kind: 'channel', kindLabel: 'YouTube 頻道' });
  const video = recognition({ kind: 'video', kindLabel: 'YouTube 影片' });

  it('offers the other dialog when the address is of the other kind', () => {
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', channel)).toEqual({ message: '這是 YouTube 頻道，要改為訂閱嗎？', action: '改為訂閱', switchTo: 'youtube-channel' });
    expect(addMismatch(PRODUCT_DECLARATIONS, 'youtube-channel', video)).toEqual({ message: '這是單支影片，要改為加入一次嗎？', action: '改為加入一次', switchTo: 'url' });
  });

  it('offers the switch for a channel whose preview a YouTube cooldown made unavailable', () => {
    const cooling = recognition({ status: 'unavailable', kind: 'channel', kindLabel: 'YouTube 頻道', message: 'YouTube 暫時限制連線。' });
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', cooling)?.switchTo).toBe('youtube-channel');
  });

  it('offers no switch for an address its type found is no subscription target', () => {
    const notFeed = recognition({ status: 'unsupported', sourceType: 'rss', kind: 'feed', kindLabel: 'RSS', message: '這個網址沒有 RSS feed。' });
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', notFeed)).toBeNull();
    expect(isUnsupportedUrl(notFeed)).toBe(false);
  });

  it('says nothing when the kind matches the dialog', () => {
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', video)).toBeNull();
    expect(addMismatch(PRODUCT_DECLARATIONS, 'youtube-channel', channel)).toBeNull();
  });

  it('reports an address no source type owns as unsupported, but not one its source type recognizes and refuses', () => {
    const page = recognition({ status: 'unsupported', sourceType: null, url: 'https://example.com/post', message: '目前還不支援這個網站的網址。' });
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', page)).toBeNull();
    expect(isUnsupportedUrl(page)).toBe(true);
    expect(UNSUPPORTED_URL).toBe('目前還不支援這個網址。');
    expect(isUnsupportedUrl(video)).toBe(false);
    expect(isUnsupportedUrl(recognition({ status: 'unsupported', sourceType: 'youtube', message: '不是有效的 YouTube 網址。' }))).toBe(false);
  });
});

describe('the subscription a page offers in the URL dialog', () => {
  const page = recognition({
    sourceType: 'web', kind: 'page', url: 'https://news.example/a',
    alternative: { intent: 'subscribe', sourceType: 'rss', kind: 'feed', kindLabel: 'RSS' },
  });

  it('switches the URL dialog to subscribing to that kind, while adding the page stays possible', () => {
    expect(addAlternative('url', page)?.switchTo).toBe('rss-feed');
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', page)).toBeNull();
  });

  it('offers nothing in a subscribe dialog or for a page that announces no feed', () => {
    expect(addAlternative('rss-feed', page)).toBeNull();
    expect(addAlternative('url', recognition({ sourceType: 'web', kind: 'page' }))).toBeNull();
  });

  it('asks the server for single items in the URL dialog and for subscriptions in a subscribe dialog', () => {
    expect([recognitionIntent('url'), recognitionIntent('rss-feed'), recognitionIntent('youtube-channel')]).toEqual(['collect', 'subscribe', 'subscribe']);
  });
});
