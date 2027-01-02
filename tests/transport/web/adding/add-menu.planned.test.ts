// Broken, a source type whose subscriptions became available still shows as not supported yet.
import { describe, expect, it } from 'vitest';
import { SourceDeclarations } from '../../../../src/shared/sources/source-registry.js';
import { SOURCE_DECLARATIONS } from '../../../../src/app/plugins/declarations.js';
import { addDialogTitles, addPlaceholder, subscriptionAddItems } from '../../../../src/transport/web/adding/add-menu.js';
import { fakeDefinition } from '../../../support/fake-source-plugin.js';

const declarations = new SourceDeclarations(SOURCE_DECLARATIONS.map((declaration) => declaration.id === 'facebook'
  ? { ...fakeDefinition('facebook', 'facebook-net'), plannedSubscriptionLabel: 'Facebook 粉專' } : declaration));

describe('a planned subscription type that a plugin provides', () => {
  it('lists its subscriptions once, among the available ones', () => {
    expect(subscriptionAddItems(declarations).map((item) => [item.label, item.mode])).toEqual([
      ['YouTube 頻道', 'youtube-channel'], ['facebook 動態', 'facebook-feed'], ['RSS', 'rss-feed'], ['X 帳號', null],
    ]);
    expect(addDialogTitles(declarations)).toEqual({
      url: '加入網址', 'youtube-channel': '訂閱 YouTube 頻道', 'rss-feed': '訂閱 RSS', 'facebook-feed': '訂閱 facebook 動態',
    });
    expect(addPlaceholder(declarations, 'url')).toBe('貼上網址');
    expect(addPlaceholder(declarations, 'facebook-feed')).toBe('貼上 facebook 動態網址');
  });
});
