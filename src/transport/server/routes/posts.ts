import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ProvidedPostCapturer } from '../../../domain/sources/index.js';
import type { ProvidedDocumentSaver } from '../../../domain/vault/index.js';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import { sanitizeTitle } from '../../../shared/documents/document-text.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { isRecord } from '../../../shared/lib/records.js';
import { isHttpUrl } from '../../../shared/lib/url.js';
import type { PostContent, PostLink, ProvidedPost, QuotedPost } from '../../../shared/sources/post-types.js';
import { serve } from '../api-route.js';
import { optionalInstant, requestedStatus } from './query-params.js';

const MAX_HANDLE_LENGTH = 200;

export interface PostRouteOptions {
  documents: ProvidedDocumentSaver;
  providedPost: ProvidedPostCapturer;
}

export function registerPostRoutes(app: FastifyInstance, { documents, providedPost }: PostRouteOptions): void {
  serve(app, API_ROUTES.submitPost, async (request: FastifyRequest<{ Body: unknown }>) => {
    const body = record(request.body, '內容');
    const status = requestedStatus(body.status, 'published');
    const captured = providedPost(text(body.platform, 'platform'), requestedPost(body));
    if (!captured) throw invalid('platform', '不是支援的平台');
    return documents.saveProvided(captured, status);
  });
}

function requestedPost(body: Record<string, unknown>): ProvidedPost {
  const author = record(body.author, 'author');
  const parts = list(body.parts, 'parts').map((part, index) => content(part, `parts[${index}]`));
  const quote = nullable(body.quote, 'quote', quotedPost);
  if (!parts.some(hasContent) && !(quote && (quote.url || hasContent(quote)))) throw invalid('parts', '沒有可以保存的內容');
  if (typeof body.complete !== 'boolean') throw invalid('complete', '必須是布林值');
  return {
    id: text(body.id, 'id'),
    url: address(body.url, 'url'),
    author: { name: name(author.name, 'author.name'), handle: nullable(author.handle, 'author.handle', handle) },
    publishedAt: nullable(body.publishedAt, 'publishedAt', instant),
    title: nullable(body.title, 'title', text),
    parts,
    quote,
    replyTo: nullable(body.replyTo, 'replyTo', address),
    complete: body.complete,
  };
}

function content(value: unknown, field: string): PostContent {
  const part = record(value, field);
  const addresses = (key: 'images' | 'videos') => optionalList(part[key], `${field}.${key}`).map((url, index) => address(url, `${field}.${key}[${index}]`));
  return {
    text: text(part.text, `${field}.text`),
    images: addresses('images'),
    videos: addresses('videos'),
    links: optionalList(part.links, `${field}.links`).map((link, index) => postLink(link, `${field}.links[${index}]`)),
  };
}

function hasContent({ text: words, images = [], videos = [], links = [] }: PostContent): boolean {
  return sanitizeTitle(words) !== null || images.length + videos.length + links.length > 0;
}

function postLink(value: unknown, field: string): PostLink {
  const link = record(value, field);
  return { url: address(link.url, `${field}.url`), title: nullable(link.title, `${field}.title`, text) };
}

function quotedPost(value: unknown, field: string): QuotedPost {
  const quote = record(value, field);
  return {
    ...content(quote, field),
    author: nullable(quote.author, `${field}.author`, name),
    url: nullable(quote.url, `${field}.url`, address),
  };
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(field, '必須是物件');
  return value;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw invalid(field, '必須是陣列');
  return value;
}

function optionalList(value: unknown, field: string): unknown[] {
  return value === undefined ? [] : list(value, field);
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalid(field, '必須是文字');
  return value;
}

function name(value: unknown, field: string): string {
  const shown = sanitizeTitle(text(value, field));
  if (!shown) throw invalid(field, '不能是空白');
  return shown;
}

function handle(value: unknown, field: string): string {
  const account = text(value, field).replace(/^@/u, '');
  if (!/^\S+$/u.test(account) || account.length > MAX_HANDLE_LENGTH) throw invalid(field, '不是帳號');
  return account;
}

function instant(value: unknown, field: string): string {
  const time = text(value, field);
  optionalInstant(time, field);
  return new Date(time).toISOString();
}

function address(value: unknown, field: string): string {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!isHttpUrl(url)) throw invalid(field, '必須是 http 或 https 網址');
  return url.href;
}

function nullable<T>(value: unknown, field: string, read: (value: unknown, field: string) => T): T | null {
  return value === null ? null : read(value, field);
}

function invalid(field: string, problem: string): CollectorError {
  return new CollectorError('invalid_request', `${field} ${problem}。`);
}
