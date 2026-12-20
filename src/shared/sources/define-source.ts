import type { SourceSettings } from '../subscriptions/subscription-types.js';
import type {
  FileImportDeclaration,
  FileImportingDefinition,
  FileImportingPlugin,
  FileImportPlugin,
  FrontmatterCodec,
  SourceDeclarationBase,
  SourceDefinition,
  SourcePlugin,
  SubscribingDefinition,
  SubscribingPlugin,
  SubscriptionDefinition,
  SubscriptionPlugin,
  UrlCollectingDefinition,
  UrlCollectingPlugin,
  UrlCollectionDefinition,
  UrlCollectionDefinitionBase,
  UrlCollectionPlugin,
} from './source-contract.js';

interface DetailsCodecSpec<D extends object, Nullable extends boolean = false> {
  allowNull?: Nullable;
  parse(value: unknown): D | null;
  errorMessage: string;
  write(details: NoInfer<D>): Record<string, unknown>;
  read(collector: Record<string, unknown>): NoInfer<Nullable> extends true ? NoInfer<D> | null : NoInfer<D>;
}

type ResolvedDetails<D extends object, Nullable extends boolean> =
  [D] extends [never] ? null : Nullable extends true ? D | null : D;

interface SourceSpecBase<D extends object = never, Nullable extends boolean = false> extends SourceDeclarationBase {
  errorStatus?: Readonly<Record<string, number>>;
  details?: DetailsCodecSpec<D, Nullable>;
}

interface SubscribingSourceSpec<
  S extends SourceSettings = SourceSettings,
  D extends object = never,
  Nullable extends boolean = false,
> extends SourceSpecBase<D, Nullable> {
  urlCollection: UrlCollectionDefinition<S> & { subscription: SubscriptionDefinition<S> };
}

interface UrlCollectingSourceSpec<
  S extends SourceSettings = SourceSettings,
  D extends object = never,
  Nullable extends boolean = false,
> extends SourceSpecBase<D, Nullable> {
  urlCollection: UrlCollectionDefinition<S>;
}

interface FileImportingSourceSpec<
  D extends object = never,
  Nullable extends boolean = false,
> extends SourceSpecBase<D, Nullable> {
  fileImport: FileImportDeclaration;
  urlCollection?: never;
}

interface PlainSourceSpec<
  D extends object = never,
  Nullable extends boolean = false,
> extends SourceSpecBase<D, Nullable> {
  urlCollection?: never;
  fileImport?: never;
}

type SubscriptionRuntime = Omit<SubscriptionPlugin, keyof SubscriptionDefinition>;

type UrlCollectionRuntime<S extends SourceSettings, D extends object | null> =
  Omit<UrlCollectionPlugin<S, D>, keyof UrlCollectionDefinitionBase | 'subscription'>;

type SubscribingUrlCollectionRuntime<S extends SourceSettings, D extends object | null> =
  UrlCollectionRuntime<S, D> & { subscription: SubscriptionRuntime };

type FileImportRuntime<D extends object | null> =
  Omit<FileImportPlugin<D>, keyof FileImportDeclaration>;

interface DefinedSubscribingSource<S extends SourceSettings, D extends object | null> {
  definition: SubscribingDefinition<S>;
  plugin(implementation: { urlCollection: SubscribingUrlCollectionRuntime<S, D> }): SubscribingPlugin<S>;
}

interface DefinedUrlCollectingSource<S extends SourceSettings, D extends object | null> {
  definition: UrlCollectingDefinition<S>;
  plugin(implementation: { urlCollection: UrlCollectionRuntime<S, D> }): UrlCollectingPlugin<S>;
}

interface DefinedFileImportingSource<D extends object | null> {
  definition: FileImportingDefinition;
  plugin(implementation: { fileImport: FileImportRuntime<D> }): FileImportingPlugin;
}

interface DefinedPlainSource {
  definition: SourceDefinition;
  plugin(): SourcePlugin;
}

interface AnySourceSpec extends SourceSpecBase<object, boolean> {
  urlCollection?: UrlCollectionDefinition;
  fileImport?: FileImportDeclaration;
}

type AnyDefinedSource =
  | DefinedSubscribingSource<SourceSettings, object | null>
  | DefinedUrlCollectingSource<SourceSettings, object | null>
  | DefinedFileImportingSource<object | null>
  | DefinedPlainSource;

function buildFrontmatterCodec(details?: DetailsCodecSpec<object, boolean>): FrontmatterCodec {
  if (!details) {
    return {
      write: () => ({}),
      read: () => null,
    };
  }
  return {
    write(value) {
      if (value === null) {
        if (details.allowNull) return {};
        throw new Error(details.errorMessage);
      }
      const parsed = details.parse(value);
      if (parsed === null) throw new Error(details.errorMessage);
      return details.write(parsed);
    },
    read(collector) {
      return details.read(collector);
    },
  };
}

/**
 * Defines a source's server `definition` and typed `plugin` builder so `details` stays strongly typed
 * across `details.write`, `details.read`, and capture methods, while erasing to `FrontmatterCodec` at the core boundary.
 */
export function defineSource<
  S extends SourceSettings,
  D extends object = never,
  const Nullable extends boolean = false,
>(
  spec: SubscribingSourceSpec<S, D, Nullable>,
): DefinedSubscribingSource<S, ResolvedDetails<D, Nullable>>;
export function defineSource<
  S extends SourceSettings = SourceSettings,
  D extends object = never,
  const Nullable extends boolean = false,
>(
  spec: UrlCollectingSourceSpec<S, D, Nullable>,
): DefinedUrlCollectingSource<S, ResolvedDetails<D, Nullable>>;
export function defineSource<
  D extends object = never,
  const Nullable extends boolean = false,
>(
  spec: FileImportingSourceSpec<D, Nullable>,
): DefinedFileImportingSource<ResolvedDetails<D, Nullable>>;
export function defineSource<
  D extends object = never,
  const Nullable extends boolean = false,
>(
  spec: PlainSourceSpec<D, Nullable>,
): DefinedPlainSource;
export function defineSource(spec: AnySourceSpec): AnyDefinedSource {
  const { details, urlCollection, fileImport, ...base } = spec;
  const frontmatter = buildFrontmatterCodec(details);

  if (urlCollection?.subscription) {
    const subscriptionDefinition = urlCollection.subscription;
    const definition: SubscribingDefinition = {
      ...base,
      frontmatter,
      urlCollection: {
        ...urlCollection,
        subscription: subscriptionDefinition,
      },
    };
    return {
      definition,
      plugin(implementation: { urlCollection: SubscribingUrlCollectionRuntime<SourceSettings, object | null> }): SubscribingPlugin {
        return {
          ...definition,
          urlCollection: {
            ...definition.urlCollection,
            ...implementation.urlCollection,
            subscription: {
              ...subscriptionDefinition,
              ...implementation.urlCollection.subscription,
            },
          },
        };
      },
    };
  }

  if (urlCollection) {
    const { subscription: _subscription, ...urlCollectionBase } = urlCollection;
    const definition: UrlCollectingDefinition = {
      ...base,
      frontmatter,
      urlCollection: urlCollectionBase,
    };
    return {
      definition,
      plugin(implementation: { urlCollection: UrlCollectionRuntime<SourceSettings, object | null> }): UrlCollectingPlugin {
        return {
          ...definition,
          urlCollection: {
            ...urlCollectionBase,
            ...implementation.urlCollection,
          },
        };
      },
    };
  }

  if (fileImport) {
    const definition: FileImportingDefinition = {
      ...base,
      frontmatter,
      fileImport,
    };
    return {
      definition,
      plugin(implementation: { fileImport: FileImportRuntime<object | null> }): FileImportingPlugin {
        return {
          ...definition,
          fileImport: {
            ...definition.fileImport,
            ...implementation.fileImport,
          },
        };
      },
    };
  }

  const definition = {
    ...base,
    frontmatter,
  };
  return {
    definition,
    plugin(): SourcePlugin {
      return definition;
    },
  };
}
