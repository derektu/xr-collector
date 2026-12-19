import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { documentSources, type TypeSubscriptions } from '../../../domain/sources/index.js';
import type { DocumentService, DocumentTrashService } from '../../../domain/vault/index.js';
import { trimSearchQueryWhitespace } from '../../../shared/api/search-query.js';
import type { SearchStatusReport, TranscriptSearch } from '../../../shared/api/search-types.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import { serve } from '../api-route.js';
import { isTrashRetentionDays, TRASH_RETENTION_DAYS } from '../../../shared/documents/trash-retention.js';
import { documentFilter, isCalendarDate, pagination, requestedContentEdit, requestedNote, requestedStatus, singleValues } from './query-params.js';
import type { SubscriptionRegistry } from './subscriptions.js';

export type DocumentTrashView = Omit<DocumentTrashService, 'purgeExpired' | 'purgeEveryDay'>;

export type DocumentServiceView = Pick<
  DocumentService,
  'listDocuments' | 'publishers' | 'count' | 'rescan' | 'createNote' | 'read' | 'updateContent' | 'setStatus' | 'delete'
> & {
  readonly trash: DocumentTrashView;
};

export interface SearchRouteOptions {
  sources: SourceRegistry;
  documents?: Pick<DocumentServiceView, 'count' | 'rescan'>;
  search?: TranscriptSearch;
}

export interface DocumentRouteOptions {
  sources: SourceRegistry;
  documents: DocumentServiceView;
  subscriptions?: SubscriptionRegistry;
  openDocument?: (documentId: string) => void;
  uiUrl?: () => string | null;
}

export function registerSearchRoutes(app: FastifyInstance, options: SearchRouteOptions): void {
  const { sources } = options;

  serve(app, API_ROUTES.search, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    if (!options.search) {
      throw new CollectorError('search_unavailable', '搜尋服務尚未啟用。');
    }
    const parameters = singleValues(request.query);
    const query = typeof parameters.q === 'string' ? trimSearchQueryWhitespace(parameters.q) : '';
    const { publishedFrom, publishedTo } = parameters;
    if (query.length > 500) {
      throw new CollectorError('invalid_request', '搜尋條件過長。');
    }
    if (
      (publishedFrom && !isCalendarDate(publishedFrom))
      || (publishedTo && !isCalendarDate(publishedTo))
      || (publishedFrom && publishedTo && publishedFrom > publishedTo)
    ) {
      throw new CollectorError('invalid_request', '發布日期篩選無效。');
    }
    const page = pagination(parameters);
    if (page.offset % page.limit !== 0) {
      throw new CollectorError('invalid_request', '搜尋的 offset 必須是 limit 的整數倍。');
    }
    return options.search.search({
      query,
      ...documentFilter(sources, parameters),
      ...(publishedFrom ? { publishedFrom } : {}),
      ...(publishedTo ? { publishedTo } : {}),
      ...page,
    });
  });

  const searchStatus = async (): Promise<SearchStatusReport> => {
    const status = options.search?.status() ?? {
      state: 'error' as const,
      indexedDocuments: 0,
      lastRebuiltAt: null,
      message: '搜尋服務尚未啟用。',
    };
    return {
      ...status,
      vaultDocuments: await options.documents?.count() ?? 0,
    };
  };

  serve(app, API_ROUTES.searchStatus, async () => ({ status: await searchStatus() }));

  serve(app, API_ROUTES.rebuildSearch, async () => {
    if (!options.search) {
      throw new CollectorError('search_unavailable', '搜尋服務尚未啟用。');
    }
    await options.documents?.rescan();
    await options.search.rebuild();
    return { status: await searchStatus() };
  });
}

export function registerDocumentRoutes(app: FastifyInstance, options: DocumentRouteOptions): void {
  const { sources, documents, subscriptions } = options;
  serve(app, API_ROUTES.documents, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    const query = singleValues(request.query);
    return documents.listDocuments(documentFilter(sources, query), pagination(query));
  });

  serve(app, API_ROUTES.documentSources, async () => {
    const byType: Record<string, TypeSubscriptions> = {};
    for (const collection of subscriptions?.all() ?? []) {
      byType[collection.type] = { subscriptions: await collection.list(), removals: await collection.listRemovals() };
    }
    return { sources: documentSources(sources, await documents.publishers(), byType) };
  });

  serve(app, API_ROUTES.createNote, async (request: FastifyRequest<{ Body: unknown }>) => ({
    document: await documents.createNote(requestedNote(request.body)),
  }));

  serve(app, API_ROUTES.document, async (request: FastifyRequest<{ Params: { id: string } }>) => ({
    document: await documents.read(request.params.id),
  }));

  serve(app, API_ROUTES.updateDocument, async (request: FastifyRequest<{ Params: { id: string }; Body: unknown }>) => ({
    document: await documents.updateContent(request.params.id, requestedContentEdit(request.body)),
  }));

  serve(app, API_ROUTES.setDocumentStatus, async (request: FastifyRequest<{ Params: { id: string }; Body: { status?: unknown } | null }>) => ({
    document: await documents.setStatus(request.params.id, requestedStatus(request.body?.status)),
  }));

  serve(app, API_ROUTES.openDocument, async (request: FastifyRequest<{ Params: { id: string } }>) => {
    const document = await documents.read(request.params.id);
    if (options.openDocument) {
      options.openDocument(document.id);
      return { mode: 'app' as const, documentId: document.id };
    }
    const base = options.uiUrl?.() ?? '';
    return { mode: 'url' as const, documentId: document.id, url: `${base}/documents/${encodeURIComponent(document.id)}` };
  });

  serve(app, API_ROUTES.deleteDocument, async (request: FastifyRequest<{ Params: { id: string } }>) =>
    documents.delete(request.params.id));

  serve(app, API_ROUTES.trash, async () => ({ documents: await documents.trash.list() }));

  serve(app, API_ROUTES.trashedDocument, async (request: FastifyRequest<{ Params: { id: string } }>) => ({
    document: await documents.trash.read(request.params.id),
  }));

  serve(app, API_ROUTES.restoreDocument, async (request: FastifyRequest<{ Params: { id: string } }>) => ({
    document: await documents.trash.restore(request.params.id),
  }));

  serve(app, API_ROUTES.purgeDocument, async (request: FastifyRequest<{ Params: { id: string } }>) =>
    documents.trash.purge(request.params.id));

  serve(app, API_ROUTES.emptyTrash, async () => documents.trash.empty());

  serve(app, API_ROUTES.trashRetention, async () => ({ retentionDays: await documents.trash.retentionDays() }));

  serve(app, API_ROUTES.setTrashRetention, async (request: FastifyRequest<{ Body: { retentionDays?: unknown } | null }>) => {
    const days = request.body?.retentionDays;
    if (!isTrashRetentionDays(days)) {
      throw new CollectorError('invalid_request', `retentionDays 必須是 ${TRASH_RETENTION_DAYS.join('、')} 其中之一。`);
    }
    await documents.trash.setRetentionDays(days);
    return { retentionDays: days };
  });
}
