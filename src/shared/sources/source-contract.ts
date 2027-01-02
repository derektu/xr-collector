import type { ContentExtent, DocumentMetadata, DocumentSourceType } from '../documents/document-types.js';
import type { WorkerSpawner } from '../lib/worker-process-types.js';
import type { ProvidedPost } from './post-types.js';
import type { SourceKindInfo, SourceSettingField } from './source-info-types.js';
import type { SourceSettings } from '../subscriptions/subscription-types.js';

/** `key` is unique within its source type; `url` is the item's canonical address; `title` is null until the source reports it. */
export interface ItemRef {
  key: string;
  url: string;
  title: string | null;
}

export interface SubscriptionTarget {
  id: string;
  title: string;
  url: string;
}

export interface ListedItem extends ItemRef {
  /** Publish time as the listing reports it, possibly approximate; null when the listing has none. */
  publishedAt: string | null;
  /** False for an item that cannot be collected yet, such as a scheduled premiere; a check passes over it. */
  eligible: boolean;
}

export interface CapturedItem<D extends object | null = object | null> {
  key: string;
  sourceUrl: string;
  title: string;
  /** `id` is null when the source reports no stable publisher ID. */
  publisher: { id: string | null; name: string };
  publishedAt: string | null;
  bodyMarkdown: string;
  contentExtent: ContentExtent;
  details: D;
}

export interface CapturedDocument<D extends object | null = object | null> extends CapturedItem<D> {
  sourceType: string;
}

export type FailureClass = 'retry_now' | 'retry_next_check' | 'skip' | 'login_required' | 'rate_limited';

export interface RequestContext {
  /** Aborting it before a request starts leaves that request out. */
  signal?: AbortSignal;
  priority?: 'interactive' | 'background';
  /** A capture skips an item published earlier than this time with `out_of_range`, before downloading its content. */
  publishedNotBefore?: string;
  /** For a capture of an item a subscription check found: that subscription's target. */
  subscription?: SubscriptionTarget;
}

export type InputClass =
  | { kind: 'item'; ref: ItemRef }
  | { kind: 'subscription'; url: string };

export interface CheckRange {
  since: Date;
  maxItems: number;
}

export interface ItemDeclaration {
  noun: string;
  measureWord: string;
  /** The keys an item of this type may have; a document file or ID with any other key is not a document. */
  keyPattern: RegExp;
  documentType: string;
  /**
   * The canonical address of an item, for a type whose keys determine it. Without it, an item's
   * address is known only from the listing or capture that reported it.
   */
  urlForKey?(key: string): string;
  /** The reader's link to a document's address; absent for a type whose documents have no address. */
  openOriginalLabel?: string;
}

export interface SubscriptionDeclaration<S extends SourceSettings = SourceSettings> {
  targetNoun: string;
  /** The settings form's fields, in order; the HTTP API lists them as the type's `settings`. */
  fields: SourceSettingField[];
  defaults: S;
  /** Whether a stored value is a complete, valid set of settings. */
  isValidSettings(value: unknown): boolean;
  /**
   * Reads settings from a request: an object with any of the settings and nothing else. Throws
   * `invalid_request` for other keys or values, and for an empty object unless `allowEmpty`.
   */
  parseSettingsPatch(value: unknown, options?: { allowEmpty?: boolean }): Partial<S>;
  describeSettings(settings: S): string;
  checkRange(settings: S, now: Date): CheckRange;
  /**
   * Canonical form of a subscription address used to deduplicate pending additions and group failed
   * requests. When omitted, `jobKey` normalizes scheme and host case while keeping path and query case.
   */
  normalizeAddress?(address: string): string;
  /**
   * The settings form's "every check" row: words and the setting fields between them, in reading
   * order. Without it, the form shows each range field with its own label.
   */
  sentence?: Array<string | { field: string }>;
}

/** Input hints the HTTP API and the UI give for an empty or unusable address of this type. */
export interface InputPrompts {
  anyInputHint: string;
  itemInputHint: string;
  subscriptionInputHint: string;
  itemPlaceholder: string;
  subscriptionPlaceholder: string;
  itemCardText: string;
}

/** `check` and `add` name the jobs of a type with subscriptions. */
export interface JobKindNames {
  item: string;
  check?: string;
  add?: string;
}

/** Shared URL-collection fields declared by a source type, without its subscription block. */
export interface UrlCollectionBase {
  /** What the type offers to collect, as the HTTP API lists it. */
  kinds: SourceKindInfo[];
  requiresLogin: boolean;
  prompts: InputPrompts;
  jobKindNames: JobKindNames;
  /** Whether the input belongs to this type, decided by syntax alone. */
  owns(input: string, url: URL | null): boolean;
}

/**
 * Collecting items of a type from their addresses: which addresses the type owns, what they ask for,
 * and the jobs that capture them. A type with subscriptions collects their items this way too.
 */
export interface UrlCollectionDeclaration<S extends SourceSettings = SourceSettings> extends UrlCollectionBase {
  subscription?: SubscriptionDeclaration<S>;
}

/** Importing local files into the Vault: accepted extensions and size limit. */
export interface FileImportDeclaration {
  /** Lowercase extensions accepted without a leading dot. */
  extensions: readonly string[];
  /** Largest source file accepted, in bytes. */
  maxFileBytes: number;
}

/** Shared identity and document metadata of a source type, without collection capability blocks. */
export interface SourceDeclarationBase {
  id: DocumentSourceType;
  label: string;
  icon: string;
  item: ItemDeclaration;
  /** A line of type-specific details the reader shows under a document's title; null shows nothing. */
  documentDetailLine?(document: DocumentMetadata): string | null;
  /** Words for the type's own failure codes, whichever way of getting documents reports them. */
  failureLabels?: Readonly<Record<string, string>>;
  /** What the add menu calls this type's subscriptions while it has none: the menu lists it as not supported yet. */
  plannedSubscriptionLabel?: string;
}

/**
 * A source type: what its documents are, and the ways it gets them. Every type declares its documents;
 * `urlCollection` and `fileImport` are the ways a plugin declares; a plugin that takes posts a client read
 * adds `capturePost`. Notes are the built-in type without any: the core creates notes itself, and the type
 * declares only what a note document is.
 */
export interface SourcePluginDeclaration<S extends SourceSettings = SourceSettings> extends SourceDeclarationBase {
  urlCollection?: UrlCollectionDeclaration<S>;
  fileImport?: FileImportDeclaration;
}

export interface PacingDeclaration {
  group: string;
  /** The source's name in cooldown messages. */
  label: string;
  waitRangeMs: { min: number; max: number };
  cooldown?: { initialMs?: number; maxMs?: number; resetAfterMs?: number } | false;
  /** Environment variable that overrides `waitRangeMs`, written `min,max`. */
  envVar?: string;
}

export interface SubscriptionStorage {
  /** The subscriptions file, relative to the Vault root. */
  subscriptionsFile: string;
  /** The file version this program reads and writes. */
  version: number;
  listKey: string;
  /** How diagnostics name the file's records, e.g. "Invalid <description> settings". */
  description: string;
}

export interface FrontmatterCodec {
  /** The fields to add after the core's own; their order is the order in the file. */
  write(details: object | null): Record<string, unknown>;
  /** The details a document carries, read from its `collector` block; throws when the fields are invalid. */
  read(collector: Record<string, unknown>): object | null;
}

export interface SubscriptionDefinition<S extends SourceSettings = SourceSettings> extends SubscriptionDeclaration<S> {
  storage: SubscriptionStorage;
}

/** Server URL-collection fields shared by definitions and plugins, without their subscription block. */
export interface UrlCollectionDefinitionBase extends UrlCollectionBase {
  /** What an owned address asks for; throws `invalid_url` or `unsupported_url` with the reason. */
  classify(input: string): InputClass;
  /** A single item's address as an item; throws `invalid_url` with the reason when it is not one. */
  parseItem(url: string): ItemRef;
  classifyFailure(error: { code: string }): FailureClass;
  pacing: PacingDeclaration | null;
}

export interface UrlCollectionDefinition<S extends SourceSettings = SourceSettings> extends UrlCollectionDefinitionBase {
  subscription?: SubscriptionDefinition<S>;
}

/** Server source fields shared by definitions and plugins, without collection capability blocks. */
export interface SourceDefinitionBase extends SourceDeclarationBase {
  frontmatter: FrontmatterCodec;
  /** HTTP statuses of the type's own error codes. */
  errorStatus?: Readonly<Record<string, number>>;
}

export interface SourceDefinition<S extends SourceSettings = SourceSettings> extends SourceDefinitionBase {
  urlCollection?: UrlCollectionDefinition<S>;
  fileImport?: FileImportDeclaration;
}

/** A server definition of a type that collects by address. */
export interface UrlCollectingDefinition<S extends SourceSettings = SourceSettings> extends SourceDefinitionBase {
  urlCollection: UrlCollectionDefinition<S>;
}

/** A server definition of a type with subscriptions. */
export interface SubscribingDefinition<S extends SourceSettings = SourceSettings> extends SourceDefinitionBase {
  urlCollection: UrlCollectionDefinition<S> & { subscription: SubscriptionDefinition<S> };
}

/** A server definition of a type that imports local files. */
export interface FileImportingDefinition extends SourceDefinitionBase {
  fileImport: FileImportDeclaration;
}

export interface SourceLogin {
  status(): 'signed_in' | 'required';
}

/**
 * What reading an item's address before collecting it found: the item as its page names it, whose `url`
 * is the address to collect; or that the address is a subscription source rather than an item.
 */
export type ItemPreview =
  | { kind: 'item'; ref: ItemRef; subscribable: boolean }
  | { kind: 'subscription' };

export interface SubscriptionPlugin<S extends SourceSettings = SourceSettings> extends SubscriptionDefinition<S> {
  resolveTarget(url: string, context: RequestContext): Promise<SubscriptionTarget>;
  /** The target's items, newest first; the core stops reading once it has what one check needs. */
  listSubscriptionItems(target: SubscriptionTarget, context: RequestContext): AsyncIterable<ListedItem>;
}

export interface ProvidedPage {
  url: string;
  html: string;
  title?: string;
}

export interface ProvidedFile {
  fileName: string;
  filePath: string;
  sizeBytes: number;
}

export interface CapturedFile<D extends object | null = object | null> {
  key: string;
  title: string;
  bodyMarkdown: string;
  details: D;
  warnings: string[];
}

export interface FileImportPlugin<D extends object | null = object | null> extends FileImportDeclaration {
  captureFile(file: ProvidedFile, signal?: AbortSignal): Promise<CapturedFile<D>>;
  close?(): Promise<void>;
}

export interface UrlCollectionPlugin<
  S extends SourceSettings = SourceSettings,
  D extends object | null = object | null,
> extends UrlCollectionDefinitionBase {
  captureItem(ref: ItemRef, context: RequestContext): Promise<CapturedItem<D>>;
  /** Captures an item from page HTML a client already loaded; absent for types that always fetch it themselves. */
  captureProvidedHtml?(page: ProvidedPage): Promise<CapturedItem<D>>;
  /** Reads an item's address once before it is collected; a type without it is recognized from the address alone. */
  previewItem?(ref: ItemRef, context: RequestContext): Promise<ItemPreview>;
  login?: SourceLogin;
  subscription?: SubscriptionPlugin<S>;
}

export interface SourcePlugin<S extends SourceSettings = SourceSettings> extends SourceDefinitionBase {
  urlCollection?: UrlCollectionPlugin<S>;
  fileImport?: FileImportPlugin;
  /** Turns a post a client read from a page into a document; throws `invalid_request` naming the field that is not this type's. */
  capturePost?(post: ProvidedPost): CapturedItem;
}

/** A plugin of a type that imports local files. */
export type FileImportingPlugin<S extends SourceSettings = SourceSettings> = SourcePlugin<S> & { fileImport: FileImportPlugin };

/** A plugin of a type that collects by address. */
export type UrlCollectingPlugin<S extends SourceSettings = SourceSettings> = SourcePlugin<S> & { urlCollection: UrlCollectionPlugin<S> };

/** A plugin of a type with subscriptions. */
export type SubscribingPlugin<S extends SourceSettings = SourceSettings> = SourcePlugin<S>
  & { urlCollection: UrlCollectionPlugin<S> & { subscription: SubscriptionPlugin<S> } };

export interface RequestChannel {
  run<T>(priority: 'interactive' | 'background', request: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export interface PluginRuntime {
  profilePath: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The path of an external program, by its path under the runtime folder without extension (`tool`, or `tool/tool` for a program that ships in its own folder) and the environment variable that may name it instead. */
  program(name: string, environmentName: string): string;
  /** This device's request channel of a pacing group the plugin declares. */
  gate(group: string): RequestChannel;
  /** Spawns an isolated child worker process when the host provides a custom launcher (e.g. Electron utilityProcess). */
  spawnWorker?: WorkerSpawner;
}

export interface SourceEntry {
  definition: SourceDefinition;
  create(runtime: PluginRuntime): SourcePlugin;
}
