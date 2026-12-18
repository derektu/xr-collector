import { collectsByUrl, type SourceRegistry } from '../../shared/sources/source-registry.js';
import { API_ROUTES, routePath } from '../../shared/api/api-routes.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { DocumentSourceType } from '../../shared/documents/document-types.js';
import type {
  RecognitionAction,
  RecognitionIntent,
  SourceCapability,
  SourceTypeInfo,
  UnsupportedUrlRecognition,
  UrlRecognition,
} from '../../shared/sources/source-info-types.js';
import type { SubscriptionPreview, SubscriptionSettings } from '../../shared/subscriptions/subscription-types.js';
import type { ItemPreview, ItemRef, SourceDefinition, SourcePluginDeclaration, UrlCollectionDefinition } from '../../shared/sources/source-contract.js';

const BARE_HOST_ADDRESS = /^[^\s/@:]+\.[^\s/]+(\/\S*)?$/u;

const INTENT_CAPABILITY: Readonly<Record<RecognitionIntent, SourceCapability>> = { collect: 'single', subscribe: 'subscription' };

export interface RecognitionContext {
  previewSubscription(type: string, url: string): Promise<SubscriptionPreview>;
  /** What reading the item's address finds; null for a type that reads nothing before collecting. */
  previewItem(type: string, ref: ItemRef): Promise<ItemPreview | null>;
}

/** The type that subscribes to the address a type recognizes, and that type's recognition of it. */
export interface Subscriber {
  info: SourceTypeInfo;
  recognize(): Promise<UrlRecognition>;
}

export interface SourceTypeDeclaration extends SourceTypeInfo {
  owns(input: string, url: URL | null): boolean;
  recognize(input: string, context: RecognitionContext, subscriber: Subscriber | null): Promise<UrlRecognition>;
}

type UrlCollectingDefinition = SourceDefinition<SubscriptionSettings> & { urlCollection: UrlCollectionDefinition<SubscriptionSettings> };

export function recognizingSourceType(declaration: UrlCollectingDefinition): SourceTypeDeclaration {
  const type = declaration.id;
  const collection = declaration.urlCollection;
  const single = collection.kinds.find((kind) => kind.capability === 'single');
  const subscribing = collection.kinds.find((kind) => kind.capability === 'subscription');
  return {
    ...sourceTypeInfo(declaration),
    owns: (input, url) => collection.owns(input, url),
    async recognize(input, context, subscriber) {
      let classified;
      try {
        classified = collection.classify(input);
      } catch (error) {
        if (error instanceof CollectorError) return unsupported(input, error.message, type);
        throw error;
      }
      if (classified.kind === 'item') {
        if (!single) return unsupported(input, collection.prompts.subscriptionInputHint, type);
        let preview: ItemPreview | null;
        try {
          preview = await context.previewItem(type, classified.ref);
        } catch (error) {
          if (error instanceof CollectorError) {
            return { status: 'unavailable', url: classified.ref.url, sourceType: type, kind: single.id, kindLabel: single.label, message: error.message };
          }
          throw error;
        }
        if (preview?.kind === 'subscription') {
          return subscriber ? subscriber.recognize() : unsupported(input, collection.prompts.itemInputHint, type);
        }
        const ref = preview?.ref ?? classified.ref;
        const offered = preview?.subscribable ? subscriber?.info.kinds.find((candidate) => candidate.capability === 'subscription') : undefined;
        return {
          status: 'ready',
          capability: 'single',
          sourceType: type,
          kind: single.id,
          kindLabel: single.label,
          url: ref.url,
          target: { id: ref.key, title: ref.title, url: ref.url },
          actions: [{
            id: 'collect', label: `收集${declaration.item.noun}`, primary: true,
            request: { method: API_ROUTES.collectItem.method, path: API_ROUTES.collectItem.path, body: { url: ref.url } },
          }],
          alternative: subscriber && offered
            ? { intent: 'subscribe', sourceType: subscriber.info.id, kind: offered.id, kindLabel: offered.label } : null,
        };
      }
      const subscriptionSpec = collection.subscription;
      if (!subscribing || !subscriptionSpec) return unsupported(classified.url, collection.prompts.itemInputHint, type);
      let preview: SubscriptionPreview;
      try {
        preview = await context.previewSubscription(type, classified.url);
      } catch (error) {
        if (error instanceof CollectorError) {
          if (error.code === 'invalid_subscription') return unsupported(classified.url, error.message, type);
          return {
            status: 'unavailable',
            url: classified.url,
            sourceType: type,
            kind: subscribing.id,
            kindLabel: subscribing.label,
            message: error.message,
          };
        }
        throw error;
      }
      const { target, subscription } = preview;
      const actions: RecognitionAction[] = !subscription
        ? [{ id: 'subscribe', label: `訂閱${subscriptionSpec.targetNoun}`, primary: true, request: { method: API_ROUTES.subscribe.method, path: API_ROUTES.subscribe.path, body: { url: target.url } } }]
        : !subscription.enabled
          ? [{ id: 'resume', label: '恢復訂閱', primary: true, request: { method: API_ROUTES.updateSubscription.method, path: routePath(API_ROUTES.updateSubscription, { type, id: target.id }), body: { enabled: true } } }]
          : [];
      return {
        status: 'ready',
        capability: 'subscription',
        sourceType: type,
        kind: subscribing.id,
        kindLabel: subscribing.label,
        url: target.url,
        target: { id: target.id, title: target.title, url: target.url },
        subscription: subscription ? { id: target.id, enabled: subscription.enabled, settings: subscription.settings } : null,
        settings: subscriptionSpec.defaults,
        autoCollection: preview.autoCollection,
        actions,
      };
    },
  };
}

/** The types that collect by address, each able to recognize the addresses it owns. */
export function sourceTypeDeclarations(sources: SourceRegistry): SourceTypeDeclaration[] {
  return sources.definitions.filter(collectsByUrl).map(recognizingSourceType);
}

/** The declarations whose types handle `intent`; every one when there is no intent. */
export function forIntent<T extends Pick<SourceTypeInfo, 'kinds'>>(declarations: readonly T[], intent: RecognitionIntent | undefined): T[] {
  if (!intent) return [...declarations];
  return declarations.filter((declaration) => declaration.kinds.some((kind) => kind.capability === INTENT_CAPABILITY[intent]));
}

/** What the HTTP API tells about a type; a type without collection by address has no kinds, login or settings. */
export function sourceTypeInfo(declaration: SourcePluginDeclaration<SubscriptionSettings>): SourceTypeInfo {
  const { id, label, icon, urlCollection } = declaration;
  return {
    id, label, icon,
    kinds: urlCollection?.kinds ?? [],
    requiresLogin: urlCollection?.requiresLogin ?? false,
    settings: urlCollection?.subscription?.fields ?? [],
  };
}

/** Recognizes `input` by the first of the types that handle `intent` to own it; by the first of all types without one. */
export async function recognizeUrl(
  input: string, declarations: readonly SourceTypeDeclaration[], context: RecognitionContext, intent?: RecognitionIntent,
): Promise<UrlRecognition> {
  const { input: trimmed, url, owner } = addressOwner(input, forIntent(declarations, intent));
  if (!owner) {
    return unsupported(trimmed, url ? '目前還不支援這個網站的網址。' : '請貼上完整網址，例如 https:// 開頭的網址。', null);
  }
  if (owner.requiresLogin) {
    return {
      status: 'login_required',
      url: trimmed,
      sourceType: owner.id,
      login: { sourceType: owner.id, label: owner.label, message: `需要先登入 ${owner.label} 才能收集這個網址的內容。` },
    };
  }
  const subscribing = intent === 'subscribe' ? undefined : addressOwner(trimmed, forIntent(declarations, 'subscribe')).owner;
  const subscriber = subscribing && subscribing !== owner
    ? { info: infoOf(subscribing), recognize: () => recognizeUrl(trimmed, declarations, context, 'subscribe') } : null;
  return owner.recognize(trimmed, context, subscriber);
}

export function addressOwner<T extends Pick<SourceTypeDeclaration, 'owns'>>(input: string, declarations: readonly T[]): { input: string; url: URL | null; owner: T | undefined } {
  const trimmed = input.trim();
  const url = absoluteUrl(trimmed);
  const owner = declarations.find((declaration) => declaration.owns(trimmed, url));
  if (!owner && !url) {
    const assumed = assumeHttps(trimmed);
    const assumedOwner = assumed ? declarations.find((declaration) => declaration.owns(assumed.input, assumed.url)) : undefined;
    if (assumed && assumedOwner) return { ...assumed, owner: assumedOwner };
  }
  return { input: trimmed, url, owner };
}

function infoOf({ id, label, icon, kinds, requiresLogin, settings }: SourceTypeInfo): SourceTypeInfo {
  return { id, label, icon, kinds, requiresLogin, settings };
}

function assumeHttps(input: string): { input: string; url: URL } | null {
  if (!BARE_HOST_ADDRESS.test(input)) return null;
  const withScheme = `https://${input}`;
  const url = absoluteUrl(withScheme);
  return url ? { input: withScheme, url } : null;
}

function absoluteUrl(input: string): URL | null {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

function unsupported(url: string, message: string, sourceType: DocumentSourceType | null): UnsupportedUrlRecognition {
  return { status: 'unsupported', url, sourceType, message };
}
