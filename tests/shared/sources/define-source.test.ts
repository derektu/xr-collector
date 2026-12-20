// Guards the developer, not the user: a source plugin whose capture output and frontmatter codec drift apart
// fails at compile time, and malformed details cannot cross the frontmatter codec boundary.
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { isRecord } from '../../../src/shared/lib/records.js';
import { defineSource } from '../../../src/shared/sources/define-source.js';
import type {
  CapturedFile,
  CapturedItem,
  FileImportingDefinition,
  FileImportingPlugin,
  ProvidedFile,
  SubscribingDefinition,
  SubscribingPlugin,
  SubscriptionDefinition,
  UrlCollectingDefinition,
  UrlCollectingPlugin,
  UrlCollectionDefinition,
} from '../../../src/shared/sources/source-contract.js';
import type { SourceSettings } from '../../../src/shared/subscriptions/subscription-types.js';

interface TestSettings extends SourceSettings {
  windowDays: number;
}

interface RequiredMeta {
  code: string;
  count: number;
}

interface NullableMeta {
  tag: string;
}

function parseRequiredMeta(value: unknown): RequiredMeta | null {
  if (!isRecord(value)) return null;
  if (typeof value.code !== 'string' || value.code.length === 0) return null;
  if (typeof value.count !== 'number' || !Number.isInteger(value.count) || value.count < 0) return null;
  return { code: value.code, count: value.count };
}

function parseNullableMeta(value: unknown): NullableMeta | null {
  if (!isRecord(value)) return null;
  if (typeof value.tag !== 'string' || value.tag.length === 0) return null;
  return { tag: value.tag };
}

const TEST_SUBSCRIPTION: SubscriptionDefinition<TestSettings> = {
  targetNoun: '頻道',
  fields: [],
  defaults: { intervalMinutes: 60, windowDays: 7 },
  isValidSettings: (value): boolean => isRecord(value) && typeof value.intervalMinutes === 'number' && typeof value.windowDays === 'number',
  parseSettingsPatch: () => ({ windowDays: 7 }),
  describeSettings: (settings) => `${settings.windowDays} 天`,
  checkRange: (settings, now) => ({ since: new Date(now.getTime() - settings.windowDays * 86_400_000), maxItems: 10 }),
  storage: {
    subscriptionsFile: 'settings/test-subscriptions.json',
    version: 1,
    listKey: 'items',
    description: 'test subscription',
  },
};

const TEST_URL_COLLECTION: UrlCollectionDefinition<SourceSettings> = {
  kinds: [{ id: 'entry', label: '條目', capability: 'single', itemNoun: '篇' }],
  requiresLogin: false,
  prompts: {
    anyInputHint: '請輸入網址。',
    itemInputHint: '請輸入條目網址。',
    subscriptionInputHint: '請輸入訂閱網址。',
    itemPlaceholder: '貼上網址',
    subscriptionPlaceholder: '',
    itemCardText: '收集這篇內容。',
  },
  jobKindNames: { item: 'entry' },
  owns: (_input, url) => url?.hostname === 'demo.example',
  classify: (input) => ({ kind: 'item', ref: { key: 'item0001', url: input, title: null } }),
  parseItem: (url) => ({ key: 'item0001', url, title: null }),
  classifyFailure: () => 'skip',
  pacing: null,
};

const TEST_SUBSCRIBING_COLLECTION: UrlCollectionDefinition<TestSettings> & { subscription: SubscriptionDefinition<TestSettings> } = {
  ...TEST_URL_COLLECTION,
  jobKindNames: { item: 'entry', check: 'feed', add: 'feed-add' },
  subscription: TEST_SUBSCRIPTION,
};

const BASE_ITEM = {
  noun: '條目',
  measureWord: '篇',
  keyPattern: /^[a-z0-9]{4,16}$/u,
  documentType: 'Article',
};

describe('defineSource frontmatter codecs and boundary validation', () => {
  it('validates required details at the frontmatter boundary and rejects null or malformed payloads', () => {
    const writeSpy = vi.fn((details: RequiredMeta) => ({ demo: { code: details.code, count: details.count } }));
    const defined = defineSource({
      id: 'demo-required',
      label: 'Demo Required',
      icon: 'demo',
      item: BASE_ITEM,
      urlCollection: TEST_SUBSCRIBING_COLLECTION,
      details: {
        parse: parseRequiredMeta,
        errorMessage: 'Invalid demo metadata',
        write(details) {
          expectTypeOf(details).toEqualTypeOf<RequiredMeta>();
          return writeSpy(details);
        },
        read(collector) {
          const raw = isRecord(collector.demo) ? collector.demo : null;
          const parsed = parseRequiredMeta(raw);
          if (!parsed) throw new Error('Invalid demo metadata');
          return parsed;
        },
      },
    });

    expect(defined.definition).not.toHaveProperty('details');
    expect(defined.definition.frontmatter.write({ code: 'abc', count: 2 })).toEqual({
      demo: { code: 'abc', count: 2 },
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);

    expect(() => defined.definition.frontmatter.write(null)).toThrow('Invalid demo metadata');
    expect(() => defined.definition.frontmatter.write({ code: '', count: 2 })).toThrow('Invalid demo metadata');
    expect(() => defined.definition.frontmatter.write({ code: 'abc', count: -1 })).toThrow('Invalid demo metadata');
    expect(writeSpy).toHaveBeenCalledTimes(1);

    expect(defined.definition.frontmatter.read({ demo: { code: 'abc', count: 2 } })).toEqual({ code: 'abc', count: 2 });
    expect(() => defined.definition.frontmatter.read({})).toThrow('Invalid demo metadata');
  });

  it('writes empty frontmatter for null when allowNull is true, while validating non-null details', () => {
    const parseSpy = vi.fn(parseNullableMeta);
    const writeSpy = vi.fn((details: NullableMeta) => ({ extra: { tag: details.tag } }));
    const defined = defineSource({
      id: 'demo-nullable',
      label: 'Demo Nullable',
      icon: 'file',
      item: BASE_ITEM,
      fileImport: { extensions: ['txt'], maxFileBytes: 1024 },
      details: {
        allowNull: true,
        parse: parseSpy,
        errorMessage: 'Invalid nullable metadata',
        write(details) {
          expectTypeOf(details).toEqualTypeOf<NullableMeta>();
          return writeSpy(details);
        },
        read(collector) {
          if (collector.extra === undefined || collector.extra === null) return null;
          const parsed = parseNullableMeta(collector.extra);
          if (!parsed) throw new Error('Invalid nullable metadata');
          return parsed;
        },
      },
    });

    expect(defined.definition.frontmatter.write(null)).toEqual({});
    expect(parseSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();

    expect(defined.definition.frontmatter.write({ tag: 'v1' })).toEqual({ extra: { tag: 'v1' } });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);

    expect(() => defined.definition.frontmatter.write({ tag: '' })).toThrow('Invalid nullable metadata');
    expect(writeSpy).toHaveBeenCalledTimes(1);

    expect(defined.definition.frontmatter.read({})).toBeNull();
    expect(defined.definition.frontmatter.read({ extra: null })).toBeNull();
    expect(defined.definition.frontmatter.read({ extra: { tag: 'v1' } })).toEqual({ tag: 'v1' });
    expect(() => defined.definition.frontmatter.read({ extra: { tag: '' } })).toThrow('Invalid nullable metadata');
  });

  it('generates a no-op frontmatter codec when details is omitted', () => {
    const defined = defineSource({
      id: 'demo-none',
      label: 'Demo None',
      icon: 'note',
      item: BASE_ITEM,
    });

    expect(defined.definition.frontmatter.write(null)).toEqual({});
    expect(defined.definition.frontmatter.read({ anything: 1 })).toBeNull();
    expect(defined.definition).not.toHaveProperty('urlCollection');
    expect(defined.definition).not.toHaveProperty('fileImport');
    expect(defined.plugin()).toBe(defined.definition);
  });
});

describe('defineSource plugin assembly and compile-time details typing', () => {
  it('binds captureItem details to D for subscribing sources and preserves subscription storage', async () => {
    const defined = defineSource({
      id: 'demo-sub',
      label: 'Demo Sub',
      icon: 'demo',
      item: BASE_ITEM,
      urlCollection: TEST_SUBSCRIBING_COLLECTION,
      details: {
        parse: parseRequiredMeta,
        errorMessage: 'Invalid demo metadata',
        write: (details) => ({ demo: details }),
        read: (collector) => {
          const parsed = parseRequiredMeta(collector.demo);
          if (!parsed) throw new Error('Invalid demo metadata');
          return parsed;
        },
      },
    });

    expectTypeOf(defined.definition).toEqualTypeOf<SubscribingDefinition<TestSettings>>();
    expectTypeOf(defined.plugin).returns.toEqualTypeOf<SubscribingPlugin<TestSettings>>();
    expectTypeOf<Parameters<typeof defined.plugin>[0]['urlCollection']['captureItem']>()
      .returns.toEqualTypeOf<Promise<CapturedItem<RequiredMeta>>>();
    expectTypeOf<NonNullable<Parameters<typeof defined.plugin>[0]['urlCollection']['captureProvidedHtml']>>()
      .returns.toEqualTypeOf<Promise<CapturedItem<RequiredMeta>>>();

    const plugin = defined.plugin({
      urlCollection: {
        async captureItem(ref) {
          return {
            key: ref.key,
            sourceUrl: ref.url,
            title: 'Title',
            publisher: { id: 'pub-1', name: 'Publisher' },
            publishedAt: null,
            bodyMarkdown: 'Body',
            contentExtent: 'full',
            details: { code: 'ok', count: 3 },
          };
        },
        subscription: {
          resolveTarget: async (url) => ({ id: 't1', title: 'Target', url }),
          async *listSubscriptionItems() {
            yield { key: 'item0001', url: 'https://demo.example/1', title: 'Item 1', publishedAt: null, eligible: true };
          },
        },
      },
    });

    expect(plugin.urlCollection.subscription.storage).toEqual(TEST_SUBSCRIPTION.storage);
    const captured = await plugin.urlCollection.captureItem({ key: 'item0001', url: 'https://demo.example/1', title: null }, {});
    expect(captured.details).toEqual({ code: 'ok', count: 3 });
    expect(await plugin.urlCollection.subscription.resolveTarget('https://demo.example/feed', {})).toEqual({
      id: 't1',
      title: 'Target',
      url: 'https://demo.example/feed',
    });
  });

  it('binds captureItem and captureProvidedHtml details to null for URL-collecting sources without details', async () => {
    const defined = defineSource({
      id: 'demo-url',
      label: 'Demo Url',
      icon: 'web',
      item: BASE_ITEM,
      urlCollection: TEST_URL_COLLECTION,
    });

    expectTypeOf(defined.definition).toEqualTypeOf<UrlCollectingDefinition<SourceSettings>>();
    expectTypeOf(defined.plugin).returns.toEqualTypeOf<UrlCollectingPlugin<SourceSettings>>();
    expectTypeOf<Parameters<typeof defined.plugin>[0]['urlCollection']['captureItem']>()
      .returns.toEqualTypeOf<Promise<CapturedItem<null>>>();
    expectTypeOf<NonNullable<Parameters<typeof defined.plugin>[0]['urlCollection']['captureProvidedHtml']>>()
      .returns.toEqualTypeOf<Promise<CapturedItem<null>>>();

    expect(defined.definition.urlCollection).not.toHaveProperty('subscription');

    const plugin = defined.plugin({
      urlCollection: {
        async captureItem(ref) {
          return {
            key: ref.key,
            sourceUrl: ref.url,
            title: 'Page',
            publisher: { id: null, name: 'demo.example' },
            publishedAt: null,
            bodyMarkdown: 'Content',
            contentExtent: 'full',
            details: null,
          };
        },
        async captureProvidedHtml(page) {
          return {
            key: 'item0001',
            sourceUrl: page.url,
            title: page.title ?? 'Untitled',
            publisher: { id: null, name: 'demo.example' },
            publishedAt: null,
            bodyMarkdown: page.html,
            contentExtent: 'full',
            details: null,
          };
        },
      },
    });

    expect(plugin.urlCollection).not.toHaveProperty('subscription');
    const captured = await plugin.urlCollection.captureItem({ key: 'item0001', url: 'https://demo.example/1', title: null }, {});
    expect(captured.details).toBeNull();
  });

  it('binds captureFile details to D | null when allowNull is true and keeps write non-null', async () => {
    const defined = defineSource({
      id: 'demo-file',
      label: 'Demo File',
      icon: 'file',
      item: BASE_ITEM,
      fileImport: { extensions: ['md'], maxFileBytes: 4096 },
      details: {
        allowNull: true,
        parse: parseNullableMeta,
        errorMessage: 'Invalid file meta',
        write: (details) => {
          expectTypeOf(details).toEqualTypeOf<NullableMeta>();
          return { extra: details };
        },
        read: (collector) => (collector.extra === undefined ? null : parseNullableMeta(collector.extra)),
      },
    });

    expectTypeOf(defined.definition).toEqualTypeOf<FileImportingDefinition>();
    expectTypeOf(defined.plugin).returns.toEqualTypeOf<FileImportingPlugin>();
    expectTypeOf<Parameters<typeof defined.plugin>[0]['fileImport']['captureFile']>()
      .toEqualTypeOf<(file: ProvidedFile, signal?: AbortSignal) => Promise<CapturedFile<NullableMeta | null>>>();

    const close = vi.fn(async () => {});
    const plugin = defined.plugin({
      fileImport: {
        async captureFile(file) {
          return {
            key: 'file0001',
            title: file.fileName,
            bodyMarkdown: 'Text',
            details: { tag: 'imported' },
            warnings: [],
          };
        },
        close,
      },
    });

    expect(plugin.fileImport.extensions).toEqual(['md']);
    expect(plugin.fileImport.maxFileBytes).toBe(4096);
    const captured = await plugin.fileImport.captureFile({ fileName: 'doc.md', filePath: '/tmp/doc.md', sizeBytes: 12 });
    expect(captured.details).toEqual({ tag: 'imported' });
    await plugin.fileImport.close?.();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps default CapturedItem and CapturedFile details erased to object | null for core consumers', () => {
    expectTypeOf<CapturedItem['details']>().toEqualTypeOf<object | null>();
    expectTypeOf<CapturedFile['details']>().toEqualTypeOf<object | null>();
    expectTypeOf<CapturedItem<null>>().not.toMatchTypeOf<CapturedItem<RequiredMeta>>();
    expectTypeOf<CapturedItem<RequiredMeta>>().not.toMatchTypeOf<CapturedItem<null>>();
    expectTypeOf<CapturedFile<RequiredMeta>>().not.toMatchTypeOf<CapturedFile<NullableMeta | null>>();
  });
});
