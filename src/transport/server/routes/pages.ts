import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { ProvidedHtmlCapturer, SourceTypeDeclaration } from '../../../domain/sources/index.js';
import type { ProvidedDocumentSaver } from '../../../domain/vault/index.js';
import { serve } from '../api-route.js';
import { ownedAddress, requiredUrl } from './addresses.js';
import type { CollectionJobs } from './jobs.js';
import type { NetworkGuard } from './network.js';
import { requestedStatus } from './query-params.js';

export interface PageRouteOptions {
  recognizers: readonly SourceTypeDeclaration[];
  network: NetworkGuard;
  documents?: ProvidedDocumentSaver;
  jobs?: CollectionJobs;
  providedHtml?: ProvidedHtmlCapturer;
}

export function registerPageRoutes(app: FastifyInstance, options: PageRouteOptions): void {
  const { recognizers, network } = options;
  serve(app, API_ROUTES.submitPage, async (request: FastifyRequest<{ Body: unknown }>) => {
    const body = typeof request.body === 'object' && request.body !== null ? request.body as Record<string, unknown> : {};
    const url = requiredUrl(body.url, '請提供網頁網址。');
    if (typeof body.html !== 'string') throw new CollectorError('invalid_request', 'html 必須是文字。');
    if (body.title !== undefined && typeof body.title !== 'string') throw new CollectorError('invalid_request', 'title 必須是文字。');
    const status: DocumentStatus = body.status === undefined ? 'published' : requestedStatus(body.status);
    const { type, input } = ownedAddress(recognizers, url, 'collect');
    const captured = options.providedHtml
      ? await options.providedHtml(type, { url: input, html: body.html, ...(body.title !== undefined ? { title: body.title } : {}) })
      : null;
    if (captured) {
      return options.documents!.saveProvided(captured, status);
    }
    network.requireOnline();
    const submission = await options.jobs!.submitItem(type, input, status);
    return { outcome: 'queued' as const, ...submission };
  });
}
