import {
  all, clean, expandButton, follows, hasMore, instant, isAdLabel, isCaption, isMoreLabel, isRepostLabel, isShown, labels, linksFrom,
  mediaIn, pathOf, pictureKeys, readEach, readText, resolve, topmost, words,
} from './dom.js';
import type { ArticleBlock, Platform, PostAddress, ShownPost, ShownQuote } from './post.js';

type Belongs = (element: Element) => boolean;

interface Permalink extends PostAddress {
  handle: string;
  link: HTMLElement;
}

interface Parts {
  texts: HTMLElement[];
  inText: Belongs;
  permalink: Permalink | null;
  handle: string | null;
  name: string | null;
}

interface Article {
  title: string;
  blocks: ArticleBlock[];
  hasText: boolean;
  isOwn: Belongs;
}

const REPLYING = /^(?:replying to|正在回覆|回覆給|回覆)/iu;
const HANDLE = /^@([A-Za-z0-9_]{1,20})$/u;
const ARTICLE_BLOCKS = 'p,h2,h3,h4,li,blockquote,pre,figcaption,[data-block="true"],div[role="link"],img';
const SNOWFLAKE_EPOCH = 1_288_834_974_657n;
const LAST_SEQUENTIAL_ID_LENGTH = 11;

// External: an X post ID holds its time in milliseconds above the lowest 22 bits; IDs given out before November 2010 are plain counters.
function publishedAt(id: string): string | null {
  return id.length > LAST_SEQUENTIAL_ID_LENGTH ? instant(Number((BigInt(id) >> 22n) + SNOWFLAKE_EPOCH)) : null;
}

function openedPost(pathname: string): string | null {
  return /\/(?:status|article)\/(\d+)/u.exec(pathname)?.[1] ?? null;
}

function permalinkOf(link: HTMLElement): Permalink | null {
  const [, handle, id] = /^\/([^/]+)\/status\/(\d+)\/?$/u.exec(pathOf(link)) ?? [];
  return handle && id ? { handle, id, url: `https://x.com/${handle}/status/${id}`, link } : null;
}

function handleIn(text: string | null): string | null {
  return HANDLE.exec(clean(text))?.[1] ?? null;
}

function isAvatarOrEmoji(element: Element): boolean {
  return element instanceof HTMLImageElement && (/profile_images|\/emoji\//u.test(element.src) || element.alt.startsWith('@'));
}

function textWithoutLanguage(root: HTMLElement, own: Belongs): HTMLElement[] {
  const label = (text: string) => isCaption(text) || isMoreLabel(text) || REPLYING.test(text) || isAdLabel(text);
  return topmost(all(root, 'div[dir="auto"]').filter((element) => own(element)
    && !element.closest('a,button,[role=button],[role=group],[data-testid="User-Name"],[data-testid="socialContext"]')
    && !element.querySelector('time') && !label(clean(element.textContent)))).slice(0, 1);
}

function partsOf(root: HTMLElement, own: Belongs, opened: string | null, guessText: boolean): Parts {
  const marked = topmost(all(root, '[data-testid="tweetText"],div[dir="auto"][lang]').filter(own));
  // External: X leaves out `lang` on a post it has translated.
  const texts = marked.length || !guessText ? marked : textWithoutLanguage(root, own);
  const inText = (element: Element) => texts.some((text) => text.contains(element));
  const outsideText = (element: Element) => own(element) && !inText(element);

  const permalinks = all(root, 'a[href*="/status/"]')
    .filter((link) => outsideText(link) && link.getAttribute('aria-hidden') !== 'true')
    .flatMap((link) => permalinkOf(link) ?? []);
  const nameBox = all(root, '[data-testid="User-Name"]').find(own) ?? root;
  const account = all(nameBox, 'span,a').filter(outsideText).map((element) => handleIn(element.textContent)).find(Boolean)?.toLowerCase();
  // External: a video can credit another account with a link to that account's post, placed before the post's own date link.
  const byAuthor = permalinks.filter((link) => link.handle.toLowerCase() === account);
  const permalink = byAuthor.find((link) => link.id === opened) ?? byAuthor[0]
    ?? permalinks.find(({ link }) => link.querySelector('time')) ?? permalinks[0] ?? null;

  // External: /i/status/<id> addresses a post without naming its author.
  const handle = permalink && permalink.handle !== 'i'
    ? permalink.handle
    : all(nameBox, 'span').filter(own).map((element) => handleIn(element.textContent)).find(Boolean) ?? null;
  return { texts, inText, permalink, handle, name: nameOf(root, nameBox, outsideText, handle) };
}

function nameOf(root: HTMLElement, nameBox: HTMLElement, outsideText: Belongs, handle: string | null): string | null {
  const profile = handle && all(nameBox, 'a[href]')
    .filter((link) => outsideText(link) && !link.closest('[data-testid="socialContext"]') && pathOf(link).toLowerCase() === `/${handle.toLowerCase()}`)
    .map((link) => clean(readText(link))).find((name) => name && !name.startsWith('@'));
  if (profile) return profile;
  const boxed = nameBox === root ? null : clean(readText(nameBox)).split(/\s*@/u)[0];
  if (boxed) return boxed;
  const first = all(root, 'div[dir="auto"],div[dir="ltr"]')
    .find((element) => outsideText(element) && clean(element.textContent) && !isRepostLabel(element.textContent));
  return first ? clean(readText(first)) || null : null;
}

function articleIn(root: HTMLElement): Article | null {
  const isOwn = (element: Element) => {
    const post = element.closest('article');
    const section = element.closest('section');
    return !(post && post !== root && root.contains(post)) && !(section && root.contains(section));
  };
  const title = all(root, 'h1,[data-testid="twitter-article-title"]').find(isOwn);
  if (!title) return null;
  const blocks = topmost(all(root, ARTICLE_BLOCKS)
    .filter((element) => follows(title, element) && isOwn(element) && !element.closest('[role=group],button')))
    .flatMap((element): ArticleBlock[] => {
      if (element.matches('div[role="link"]')) return embeddedPost(element);
      const text = words(element) ? readText(element) : '';
      const block = { text: text && element.tagName === 'LI' ? `- ${text}` : text, links: linksFrom('x', all(element, 'a[href]'), () => true) };
      return [...(text ? [block] : []), ...pictureKeys(element).map((mediaKey) => ({ mediaKey }))];
    });
  return { title: clean(readText(title)), blocks, hasText: blocks.some((block) => 'text' in block), isOwn };
}

function embeddedPost(element: HTMLElement): ArticleBlock[] {
  const id = all(element, 'a[href*="/status/"]').map((link) => openedPost(pathOf(link))).find(Boolean);
  return id ? [{ text: `https://x.com/i/status/${id}`, links: [] }] : [];
}

function textOf(blocks: readonly ArticleBlock[]): string {
  return blocks.flatMap((block) => 'text' in block ? [block.text] : []).join('\n\n');
}

function articleMark(root: HTMLElement, own: Belongs, { permalink, inText }: Parts): HTMLElement | null {
  const id = permalink?.id;
  const isMark = (element: HTMLElement) => !(element instanceof HTMLAnchorElement) || !id || pathOf(element).includes(`/article/${id}`);
  return all(root, 'a[href*="/article/"],[data-testid*="rticle"],img[alt="Article cover image"]').find((element) => own(element) && isMark(element))
    ?? all(root, 'span,div').find((element) => own(element) && !inText(element) && !element.children.length && /^(?:article|文章)$/iu.test(clean(element.textContent))) ?? null;
}

function previewText(root: HTMLElement, mark: HTMLElement, permalink: Permalink | null, title: string | null): string {
  let box = mark;
  while (box.parentElement && box.parentElement !== root && !box.parentElement.querySelector('[role=group]')
    && !(permalink && permalink.link !== mark && box.parentElement.contains(permalink.link))) box = box.parentElement;
  return readText(box).split('\n').filter((line) => !/^(?:article|文章)$/iu.test(line.trim()) && line.trim() !== title).join('\n').trim();
}

// External: at /<account>/article/<id> the article itself is not in an `article` element; those there are embedded posts and replies.
function articlePage(pathname: string): ShownPost | null {
  const [, handle, id] = /^\/([^/]+)\/article\/(\d+)\/?$/u.exec(pathname) ?? [];
  const heading = all(document, 'h1').find((element) => !element.closest('article,[hidden]') && element.getAttribute('dir') === 'auto');
  if (!handle || !id || !heading?.parentElement) return null;
  let root = heading.parentElement;
  while (root.parentElement && root.parentElement !== document.body && !root.querySelector('p,h2,h3')) root = root.parentElement;
  const article = articleIn(root);
  if (!article) return null;
  const name = all(root, 'a[href]').filter((link) => pathOf(link) === `/${handle}`)
    .map((link) => clean(link.textContent) || clean(link.querySelector('img')?.alt)).find((text) => text && !text.startsWith('@'));
  return {
    address: { id, url: `https://x.com/${handle}/status/${id}` },
    author: { name: name ?? handle, handle },
    publishedAt: publishedAt(id),
    title: article.title,
    text: textOf(article.blocks),
    article: article.blocks,
    links: [],
    media: mediaIn(root, (element) => !article.isOwn(element) || isAvatarOrEmoji(element)),
    quote: null,
    truncated: !article.hasText,
    promoted: false,
    expandButton: null,
  };
}

function quoteIn(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>('article')
    ?? all(root, 'div[role="link"]').find((element) => element.querySelector('[data-testid="User-Name"],[data-testid="tweetText"],div[dir="auto"][lang]')) ?? null;
}

function readQuote(root: HTMLElement, quote: HTMLElement): ShownQuote {
  const parts = partsOf(quote, () => true, null, true);
  const shell = quote.closest<HTMLElement>('div[role="link"]');
  // External: X can lay the quoted post's only link over the whole box, hidden from screen readers.
  const overlay = shell && root.contains(shell) ? all(shell, 'a[href*="/status/"]').map(permalinkOf).find(Boolean) : null;
  return {
    author: parts.name ?? parts.handle,
    url: (parts.permalink ?? overlay)?.url ?? null,
    text: parts.texts.map((text) => readText(text)).join('\n\n'),
    links: linksFrom('x', all(quote, 'a[href]'), parts.inText),
    media: mediaIn(quote, (element) => parts.inText(element) || isAvatarOrEmoji(element)),
    truncated: hasMore(quote),
  };
}

function readPost(root: HTMLElement, opened: string | null): ShownPost {
  const article = articleIn(root);
  const quote = article?.hasText ? null : quoteIn(root);
  const own = (element: Element) => !quote?.contains(element);
  const mark = articleMark(root, own, partsOf(root, own, opened, false));
  const isArticle = Boolean(mark ?? article?.hasText);
  const parts = partsOf(root, own, opened, !isArticle);
  const { permalink } = parts;
  // External: a timeline card of an article shows its headline and a short preview, which look like the article's first blocks.
  const showsBody = article !== null && article.hasText
    && (article.blocks.filter((block) => 'text' in block).length >= 3 || (permalink !== null && permalink.id === opened));
  const body = showsBody ? article : null;
  const text = parts.texts.map((element) => readText(element)).join('\n\n');
  const title = isArticle ? article?.title ?? null : null;

  const outsideText = all(root, 'a[href]').filter((link) => own(link) && !parts.inText(link));
  const cards = outsideText.filter((link) => link.closest('[data-testid="card.wrapper"]'));
  const anchors = [...parts.texts.flatMap((element) => all(element, 'a[href]')), ...(cards.length ? cards : outsideText)];
  const shownLabels = labels(root, (element) => !own(element) || parts.inText(element) || Boolean(element.closest('button,[role=button],[role=group],form')));
  // External: a logged-in timeline shows ads that carry neither a link to the post nor an ad label.
  const promoted = (!permalink && parts.handle !== null) || shownLabels.some(isAdLabel) || root.closest('[data-testid="placementTracking"]') !== null;
  return {
    address: permalink && { id: permalink.id, url: permalink.url },
    author: { name: parts.name, handle: parts.handle },
    publishedAt: permalink && publishedAt(permalink.id),
    title,
    text: body ? textOf(body.blocks) : text || (mark ? previewText(root, mark, permalink, title) : ''),
    article: body?.blocks ?? null,
    links: body ? [] : linksFrom('x', anchors, parts.inText),
    media: mediaIn(root, (element) => isAvatarOrEmoji(element) || (body ? !body.isOwn(element) : !own(element) || parts.inText(element))),
    quote: quote && readQuote(root, quote),
    truncated: !body && (isArticle || hasMore(root, (element) => !own(element) || element.getAttribute('aria-label') === 'More')),
    promoted,
    expandButton: expandButton(root, 'article'),
  };
}

// External: X wraps a reposted post in another `article` that says only who reposted it.
function withoutRepostWrapper(root: HTMLElement, opened: string | null): HTMLElement {
  const inner = root.querySelector<HTMLElement>('article');
  const outside = (element: Element) => !inner?.contains(element);
  const isWrapper = inner && !partsOf(root, outside, opened, false).permalink && labels(root, (element) => !outside(element)).some(isRepostLabel);
  return isWrapper ? inner : root;
}

function posts(pathname: string): ShownPost[] {
  const page = articlePage(pathname);
  if (page) return [page];
  const opened = openedPost(pathname);
  const articles = all(document, 'article').filter((element) => !element.parentElement?.closest('article') && isShown(element));
  return readEach(articles, (element) => readPost(withoutRepostWrapper(element, opened), opened));
}

export const x: Platform = { id: 'x', openedPost, posts };
