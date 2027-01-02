import { deadline } from '../deadline.js';
import { clean, isVideoCover, nextChange } from './dom.js';
import type { PagePosts, Platform, PostContent, PostReading, PostSummary, ReadPost, ShownContent, ShownMedia, ShownPost, ShownQuote } from './post.js';
import { APPEAR_TIMEOUT_MS, EXPAND_TIMEOUT_MS } from './limits.js';
import { mergeOrder, threadAround, type ThreadPost } from './thread.js';

const OPENING_LENGTH = 200;

type SeenPost = ShownPost & ThreadPost;
type Section = Pick<ShownContent, 'links' | 'media'> & { texts: string[] };

export interface PageReader {
  posts(): Promise<PagePosts>;
  read(id: string): Promise<PostReading>;
}

declare global {
  var xrCollectorPosts: PageReader | undefined;
}

export function pageReader(platform: Platform): PageReader {
  const openedId = () => platform.openedPost(location.pathname);
  const shownPosts = () => platform.posts(location.pathname);

  async function posts(): Promise<PagePosts> {
    const limit = deadline(APPEAR_TIMEOUT_MS);
    for (;;) {
      const opened = openedId();
      const summaries = shownPosts().flatMap(summaryOf);
      const found = summaries.some(({ id }) => id === opened);
      if (found || opened === null || limit.aborted) return { posts: summaries, openedId: found ? opened : null };
      await nextChange(limit);
    }
  }

  async function read(id: string): Promise<PostReading> {
    const seen = new Map<string, SeenPost>();
    let order: string[] = [];
    let buttons = new Map<string, HTMLElement>();
    const pressed = new Map<string, number>();
    const look = () => {
      const now = withKeys(shownPosts());
      for (const post of now) seen.set(post.key, mergePost(seen.get(post.key), post));
      order = mergeOrder(order, [...new Set(now.map(({ key }) => key))]);
      buttons = new Map(now.flatMap(({ key, truncated, expandButton }) => truncated && expandButton ? [[key, expandButton]] : []));
      return threadAround(order.flatMap((key) => seen.get(key) ?? []), id);
    };
    const isStuck = ({ key, text, truncated }: SeenPost) => {
      const before = pressed.get(key);
      return before !== undefined && (truncated || lengthOf(text) <= before);
    };

    const appears = deadline(APPEAR_TIMEOUT_MS);
    let expands: AbortSignal | null = null;
    for (;;) {
      if (openedId() !== id) return { outcome: 'moved' };
      const thread = look();
      if (!thread) {
        if (appears.aborted) return { outcome: 'unreadable' };
        await nextChange(appears);
        continue;
      }
      const next = expands?.aborted ? undefined : thread.parts.find(({ key }) => buttons.has(key) && !pressed.has(key));
      if (next) {
        expands ??= deadline(EXPAND_TIMEOUT_MS);
        pressed.set(next.key, lengthOf(next.text));
        buttons.get(next.key)?.click();
        continue;
      }
      if (expands && !expands.aborted && thread.parts.some(isStuck)) {
        await nextChange(expands);
        continue;
      }
      const complete = !thread.parts.some((part) => part.truncated || isStuck(part));
      return documentOf(platform, thread.parts, thread.above?.address?.url ?? null, id, complete);
    }
  }

  return { posts, read };
}

function withKeys(posts: readonly ShownPost[]): SeenPost[] {
  const repeats = new Map<string, number>();
  return posts.map((post) => {
    const { address, author, text } = post;
    const looks = `~${author.handle ?? author.name ?? ''}|${text.slice(0, 80)}`;
    const repeat = repeats.get(looks) ?? 0;
    if (!address) repeats.set(looks, repeat + 1);
    return { ...post, key: address?.id ?? `${looks}|${repeat}`, handle: author.handle };
  });
}

function lengthOf(text: string): number {
  return text.replace(/\s+/gu, '').replace(/(?:…|\.{3})+$/u, '').length;
}

function summaryOf({ address, author, title, text, quote, media }: ShownPost): PostSummary[] {
  const name = author.name ?? author.handle;
  if (!address || !name) return [];
  return [{
    id: address.id,
    author: name,
    opening: [...clean(title ?? (text || quote?.text))].slice(0, OPENING_LENGTH).join(''),
    imageCount: media.filter(({ kind }) => kind === 'image').length,
  }];
}

function mergePost(old: SeenPost | undefined, now: SeenPost): SeenPost {
  if (!old) return now;
  const keepsOldText = (now.truncated && !old.truncated) || (old.text.length > now.text.length && (now.truncated || !now.text));
  const { title, text, article, links, truncated } = keepsOldText ? old : now;
  return {
    ...now,
    title, text, article, links, truncated,
    author: now.author.name ? now.author : old.author,
    publishedAt: now.publishedAt ?? old.publishedAt,
    media: mergeMedia(old.media, now.media),
    quote: old.quote && now.quote ? mergeQuote(old.quote, now.quote) : now.quote ?? old.quote,
  };
}

function mergeQuote(old: ShownQuote, now: ShownQuote): ShownQuote {
  return { ...(old.text.length > now.text.length ? old : now), media: mergeMedia(old.media, now.media) };
}

function mergeMedia(old: readonly ShownMedia[], now: readonly ShownMedia[]): ShownMedia[] {
  const covers = new Set(now.flatMap(({ kind, key }) => kind === 'video' ? [key.slice('video:'.length)] : []));
  const wasCover = ({ kind, key, src }: ShownMedia) => covers.size > 0
    && (kind === 'image' ? covers.has(key) || isVideoCover(src) : /^video:\d+$/u.test(key));
  const kept = old.filter((item) => !wasCover(item) && (item.src || item.kind === 'video'));
  const known = new Map(kept.map((item) => [item.key, item]));
  for (const item of now) if (known.has(item.key) && item.src) known.set(item.key, item);
  const images = (items: Iterable<ShownMedia>) => [...items].filter(({ kind }) => kind === 'image').length;
  const fresh = now.filter((item) => !known.has(item.key) && (item.src || item.kind === 'video' || images(kept) < images(now)));
  return [...known.values(), ...fresh];
}

function documentOf(platform: Platform, parts: readonly SeenPost[], replyTo: string | null, openedKey: string, complete: boolean): PostReading {
  const first = parts.find(({ address }) => address !== null);
  const name = first?.author.name ?? first?.author.handle;
  if (!first?.address || !name) return { outcome: 'unreadable' };
  const quoting = parts.filter(({ quote }) => quote !== null);
  const quotingPost = quoting.find(({ key }) => key === openedKey) ?? quoting[0];
  const quote = quotingPost?.quote ?? null;
  if (!parts.some(hasContent) && !(quote && (quote.url || hasContent(quote)))) return { outcome: 'unreadable' };
  const post: ReadPost = {
    platform: platform.id,
    ...first.address,
    author: { name, handle: first.author.handle },
    publishedAt: first.publishedAt,
    title: first.title,
    parts: parts.flatMap((part) => partContents(part, part !== first, part !== quotingPost)),
    quote: quote && { author: quote.author, url: quote.url, ...contentOf(quote, quote.url ?? first.address.url) },
    replyTo,
    complete: complete && quoting.length < 2 && !quote?.truncated,
  };
  return { outcome: 'read', post };
}

function partContents(post: SeenPost, showsTitle: boolean, linksQuote: boolean): PostContent[] {
  const url = post.address?.url ?? null;
  const title = showsTitle && post.title ? [{ text: post.title, images: [], videos: [], links: [] }] : [];
  const quoted = linksQuote && post.quote?.url ? [{ url: post.quote.url, title: null }] : [];
  if (!post.article) {
    const content = contentOf(post, url);
    return [...title, { ...content, links: [...content.links, ...quoted] }];
  }
  return [...title, ...articleContents(post.article, post.media, url)];
}

function contentOf({ text, links, media }: Omit<ShownContent, 'truncated'>, postUrl: string | null): Required<PostContent> {
  return {
    text,
    images: media.filter(({ kind, src }) => kind === 'image' && isWebAddress(src)).map(({ src }) => src),
    videos: postUrl && media.some(({ kind }) => kind === 'video') ? [postUrl] : [],
    links,
  };
}

function hasContent({ text, links, media }: ShownContent): boolean {
  return clean(text) !== '' || links.length > 0 || media.some(({ kind, src }) => kind === 'video' || isWebAddress(src));
}

function isWebAddress(src: string): boolean {
  return URL.canParse(src) && /^https?:$/u.test(new URL(src).protocol);
}

function articleContents(blocks: NonNullable<ShownPost['article']>, media: readonly ShownMedia[], url: string | null): PostContent[] {
  const placed = new Set(blocks.flatMap((block) => 'mediaKey' in block ? [block.mediaKey] : []));
  const sections: Section[] = [{ texts: [], links: [], media: media.filter(({ key }) => !placed.has(key)) }];
  for (const block of blocks) {
    let section = sections.at(-1);
    if (!section || ('text' in block && section.media.length)) {
      section = { texts: [], links: [], media: [] };
      sections.push(section);
    }
    if ('text' in block) {
      section.texts.push(block.text);
      section.links.push(...block.links);
    } else {
      section.media.push(...media.filter(({ key }) => key === block.mediaKey));
    }
  }
  return sections.filter(({ texts, media: shown }) => texts.length + shown.length > 0)
    .map(({ texts, links, media: shown }) => contentOf({ text: texts.join('\n\n'), links, media: shown }, url));
}
