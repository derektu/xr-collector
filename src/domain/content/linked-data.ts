import { htmlToText } from './markdown.js';

export interface LinkedArticle {
  headline: string | null;
  publisher: string | null;
  published: string | null;
  body: string | null;
}

const ARTICLE_TYPES: ReadonlySet<string> = new Set(['Article', 'NewsArticle', 'BlogPosting']);

export function linkedArticle(document: Document): LinkedArticle {
  const articles: Record<string, unknown>[] = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    const data = parsed(script.textContent ?? '');
    if (data !== undefined) collectArticles(data, articles);
  }
  const longest = articles
    .filter((article) => typeof article.articleBody === 'string')
    .sort((left, right) => String(right.articleBody).length - String(left.articleBody).length)[0];
  const first = (read: (article: Record<string, unknown>) => string | null) =>
    articles.map(read).find((value): value is string => Boolean(value)) ?? null;
  return {
    headline: first((article) => text(article.headline)),
    publisher: first((article) => text(article.publisher) ?? text(record(article.publisher)?.name)),
    published: first((article) => text(article.datePublished)),
    body: longest ? bodyText(String(longest.articleBody)) : null,
  };
}

function bodyText(body: string): string | null {
  const text = looksLikeHtml(body) ? htmlToText(body) : body;
  return text.trim() || null;
}

function looksLikeHtml(text: string): boolean {
  return /<\/[a-z]|<(?:p|br|div)[\s/>]/iu.test(text);
}

function parsed(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

function collectArticles(value: unknown, found: Record<string, unknown>[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectArticles(entry, found);
    return;
  }
  const node = record(value);
  if (!node) return;
  const types = [node['@type']].flat();
  if (types.some((type) => typeof type === 'string' && ARTICLE_TYPES.has(type))) found.push(node);
  if (node['@graph'] !== undefined) collectArticles(node['@graph'], found);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
