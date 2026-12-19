import type {
  FileImportDeclaration, PacingDeclaration, SourceDefinition, SourcePluginDeclaration, SubscribingDefinition, SubscriptionDeclaration, UrlCollectionDeclaration, UrlCollectionDefinition,
} from './source-contract.js';
import type { SubscriptionExchange } from '../subscriptions/subscription-exchange.js';
import type { JobRole } from '../jobs/job-types.js';
import type { SubscriptionSettings } from '../subscriptions/subscription-types.js';
import { withCommonSettings, type WithCommonSubscription } from './collection-settings.js';

/** A source type that collects items from their addresses. */
export type UrlCollectingDeclaration = SourcePluginDeclaration<SubscriptionSettings>
  & { urlCollection: UrlCollectionDeclaration<SubscriptionSettings> };

/** A source type with subscriptions, which collect their items from addresses too. */
export type SubscribingDeclaration = SourcePluginDeclaration<SubscriptionSettings>
  & { urlCollection: UrlCollectionDeclaration<SubscriptionSettings> & { subscription: SubscriptionDeclaration<SubscriptionSettings> } };

/** A source type that imports local files. */
export type FileImportingDeclaration = SourcePluginDeclaration<SubscriptionSettings>
  & { fileImport: FileImportDeclaration };

type CollectionWithCommonSettings<C extends UrlCollectionDeclaration> = Omit<C, 'subscription'> & {
  subscription?: WithCommonSubscription<NonNullable<C['subscription']>>;
};

function collectionWithCommonSettings<C extends UrlCollectionDeclaration>(urlCollection: C): CollectionWithCommonSettings<C> {
  const { subscription, ...collection } = urlCollection;
  return subscription ? { ...collection, subscription: withCommonSettings(subscription) } : collection;
}

type SourceWithCommonSettings<D extends SourcePluginDeclaration> = Omit<D, 'urlCollection'> & {
  urlCollection?: CollectionWithCommonSettings<NonNullable<D['urlCollection']>>;
};

function withCommonSourceSettings<D extends SourcePluginDeclaration>(source: D): SourceWithCommonSettings<D> {
  const { urlCollection, ...rest } = source;
  if (!urlCollection) return rest;
  return { ...rest, urlCollection: collectionWithCommonSettings(urlCollection) };
}

/** Whether a type, at any layer of the contract, collects by address. */
export function collectsByUrl<D extends { urlCollection?: object }>(declaration: D): declaration is D & { urlCollection: NonNullable<D['urlCollection']> } {
  return declaration.urlCollection !== undefined;
}

/** Whether a type, at any layer of the contract, has subscriptions. */
export function subscribes<D extends { urlCollection?: { subscription?: object } }>(
  declaration: D,
): declaration is D & { urlCollection: NonNullable<D['urlCollection']> & { subscription: NonNullable<NonNullable<D['urlCollection']>['subscription']> } } {
  return declaration.urlCollection?.subscription !== undefined;
}

/** Whether a type, at any layer of the contract, imports local files. */
export function importsFiles<D extends { fileImport?: object }>(declaration: D): declaration is D & { fileImport: NonNullable<D['fileImport']> } {
  return declaration.fileImport !== undefined;
}

/**
 * The source types as the core uses them: each subscribing type's settings carry the settings every
 * type has (`documentStatus`) besides the ones its plugin declares. `urlCollecting`, `subscribing`
 * and `fileImporting` list the types with each capability, in the declared order.
 */
export class SourceDeclarations {
  readonly list: readonly SourcePluginDeclaration<SubscriptionSettings>[];
  readonly urlCollecting: readonly UrlCollectingDeclaration[];
  readonly subscribing: readonly SubscribingDeclaration[];
  readonly fileImporting: readonly FileImportingDeclaration[];
  private readonly byId: ReadonlyMap<string, SourcePluginDeclaration<SubscriptionSettings>>;

  constructor(declared: readonly SourcePluginDeclaration[]) {
    if (declared.length === 0) throw new Error('No source types are given');
    const list = declared.map((declaration) => withCommonSourceSettings(declaration));
    const byId = new Map<string, SourcePluginDeclaration<SubscriptionSettings>>();
    for (const declaration of list) {
      if (byId.has(declaration.id)) throw new Error(`Source type ${declaration.id} is given twice`);
      byId.set(declaration.id, declaration);
    }
    this.list = Object.freeze([...list]);
    this.urlCollecting = Object.freeze(list.filter(collectsByUrl));
    this.subscribing = Object.freeze(list.filter(subscribes));
    this.fileImporting = Object.freeze(list.filter(importsFiles));
    this.byId = byId;
    if (new.target === SourceDeclarations) Object.freeze(this);
  }

  get(type: string): SourcePluginDeclaration<SubscriptionSettings> | undefined {
    return this.byId.get(type);
  }

  /** How a type collects by address; undefined for a type that does not. */
  urlCollection(type: string): UrlCollectionDeclaration<SubscriptionSettings> | undefined {
    return this.byId.get(type)?.urlCollection;
  }

  /** A type's subscriptions; undefined for a type without them. */
  subscription(type: string): SubscriptionDeclaration<SubscriptionSettings> | undefined {
    return this.byId.get(type)?.urlCollection?.subscription;
  }

  subscriptionKindLabel(type: string): string {
    const declaration = this.byId.get(type);
    return declaration?.urlCollection?.kinds.find((kind) => kind.capability === 'subscription')?.label ?? declaration?.label ?? type;
  }

  /** The wire kind of a type's job with this role; null when the type has no job of that role. */
  jobKind(type: string, role: JobRole): string | null {
    const name = this.urlCollection(type)?.jobKindNames[role];
    return name ? `${type}.${name}` : null;
  }
}

/** `file` is relative to the Vault root; `description` names its content in diagnostics. */
export interface ScheduleFileInfo {
  file: string;
  description: string;
}

export class SourceRegistry extends SourceDeclarations {
  readonly definitions: readonly SourceDefinition<SubscriptionSettings>[];
  readonly subscriptionDefinitions: readonly SubscribingDefinition<SubscriptionSettings>[];
  /** The request groups the types declare, each once, in the declared order of the first type in it. */
  readonly pacingGroups: readonly PacingDeclaration[];
  readonly schedule: Readonly<ScheduleFileInfo>;
  readonly exchange: SubscriptionExchange;
  private readonly definitionById: ReadonlyMap<string, SourceDefinition<SubscriptionSettings>>;

  constructor(
    declared: readonly SourceDefinition[],
    schedule: ScheduleFileInfo,
    exchange: (registry: SourceRegistry) => SubscriptionExchange,
  ) {
    super(declared);
    this.definitions = Object.freeze(declared.map((definition) => withCommonSourceSettings(definition)));
    this.subscriptionDefinitions = Object.freeze(this.definitions.filter(subscribes));
    const groups = new Map<string, PacingDeclaration>();
    for (const definition of this.definitions) {
      const pacing = definition.urlCollection?.pacing;
      if (pacing && !groups.has(pacing.group)) groups.set(pacing.group, pacing);
    }
    this.pacingGroups = Object.freeze([...groups.values()]);
    this.schedule = Object.freeze({ ...schedule });
    this.definitionById = new Map(this.definitions.map((definition) => [definition.id, definition]));
    this.exchange = exchange(this);
    Object.freeze(this);
  }

  definition(type: string): SourceDefinition<SubscriptionSettings> | undefined {
    return this.definitionById.get(type);
  }

  /** How a type collects by address on the server; undefined for a type that does not. */
  urlCollectionDefinition(type: string): UrlCollectionDefinition<SubscriptionSettings> | undefined {
    return this.definitionById.get(type)?.urlCollection;
  }

  /** The name of a request group in messages; the group itself when no type declares it. */
  pacingLabel(group: string): string {
    return this.pacingGroups.find((pacing) => pacing.group === group)?.label ?? group;
  }

  /** The definition of a type with subscriptions; throws for any other type. */
  requireSubscribing(type: string): SubscribingDefinition<SubscriptionSettings> {
    const definition = this.subscriptionDefinitions.find((candidate) => candidate.id === type);
    if (!definition) throw new Error(`Source type ${type} has no subscriptions`);
    return definition;
  }

  require(type: string): SourceDefinition<SubscriptionSettings> {
    const definition = this.definitionById.get(type);
    if (!definition) throw new Error(`Source type ${type} is not registered`);
    return definition;
  }

  checkPlugins(plugins: readonly { id: string }[]): void {
    const registered = this.definitions.map((definition) => definition.id);
    const given = plugins.map((plugin) => plugin.id);
    if (registered.join('\n') !== given.join('\n')) {
      throw new Error(`The plugins (${given.join(', ') || 'none'}) are not the registered source types (${registered.join(', ')})`);
    }
  }
}
