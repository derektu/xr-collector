import {
  all, clean, expandButton, hasMore, instant, isAdLabel, isCaption, isPinnedLabel, isRepostLabel, isShown, labels, linksFrom,
  mediaIn, pathOf, readEach, readText, topmost,
} from './dom.js';
import type { Platform, PostAddress, ShownPost, ShownQuote } from './post.js';

type Belongs = (element: Element) => boolean;

interface Parts {
  texts: HTMLElement[];
  inText: Belongs;
  handle: string | null;
  address: PostAddress | null;
  publishedAt: string | null;
}

const POST_BOX = '[data-pressable-container="true"]';
const REMAINING = /^(?:view \d+ more(?: posts?| replies)?|(?:查看|顯示)(?:其他|另外|更多)?\s*\d+\s*(?:則|篇).*)$/iu;
const LIKE = /^(?:like|unlike|讚|按讚|收回讚)$/iu;
const SOUND = /audio|muted|音訊|靜音|音樂/iu;

function openedPost(pathname: string): string | null {
  return /\/post\/([^/]+)/u.exec(pathname)?.[1] ?? null;
}

function iconName(icon: Element): string {
  return `${icon.getAttribute('aria-label') ?? ''} ${icon.getAttribute('title') ?? ''} ${icon.textContent}`;
}

// External: Threads puts an author's "1/5" into the text as three elements.
function isCounter(element: Element): boolean {
  const [position = '', slash, total = ''] = [...element.children].map((child) => clean(child.textContent));
  return element.children.length === 3 && slash === '/' && /^\d{1,3}$/u.test(position) && /^\d{1,3}$/u.test(total);
}

// External: the line naming a post's music looks like text; it is the muted-sound icon followed by the song.
function isMusic(text: HTMLElement, root: HTMLElement): boolean {
  const length = clean(text.textContent).length;
  let box: HTMLElement | null = text;
  for (let depth = 0; depth < 4 && box && box !== root; depth += 1, box = box.parentElement) {
    if (box.querySelector('time')) return false;
    if (all(box, 'svg').some((icon) => SOUND.test(iconName(icon))) && box.innerText.length < length + 20) return true;
  }
  return false;
}

function isTextOf(root: HTMLElement, element: HTMLElement): boolean {
  if (element.querySelector('time') || element.closest('time')) return false;
  const button = element.closest('button,[role=button]');
  if (button && button !== root && root.contains(button)) return false;
  const link = element.closest('a[href]');
  if (link && root.contains(link) && !pathOf(link).includes('/post/')) return false;
  const text = clean(element.textContent);
  return text !== '' && !isCaption(text) && !REMAINING.test(text) && !isAdLabel(text) && !isPinnedLabel(text)
    && !(isRepostLabel(text) && text.length < 60) && !isMusic(element, root);
}

function partsOf(root: HTMLElement, own: Belongs): Parts {
  const time = [...root.querySelectorAll('time')].find(own);
  const links = all(root, 'a[href]').filter(own).map(pathOf);
  const timeLink = time?.closest('a[href]');
  const [, author, id] = [...(timeLink ? [pathOf(timeLink)] : []), ...links].map((path) => /^\/@([^/]+)\/post\/([^/]+)/u.exec(path)).find(Boolean) ?? [];
  const handle = author ?? links.map((path) => /^\/@([^/]+)\/?$/u.exec(path)?.[1]).find(Boolean) ?? null;
  const found = topmost(all(root, 'span[dir="auto"]').filter((element) => own(element) && isTextOf(root, element)));
  // External: a compact reply shows its author's account as plain text in front of the words.
  const texts = found.length > 1 && clean(found[0]?.textContent) === handle ? found.slice(1) : found;
  return {
    texts,
    inText: (element) => texts.some((text) => text.contains(element)),
    handle,
    address: author && id ? { id, url: `https://www.threads.com/@${author}/post/${id}` } : null,
    publishedAt: time?.dateTime ? instant(time.dateTime) : null,
  };
}

function isAvatar(element: Element): boolean {
  const link = element.closest('a[href]');
  return link !== null && /^\/@[^/]+\/?$/u.test(pathOf(link));
}

function readBody(texts: readonly HTMLElement[]): string {
  return texts.map((text) => readText(text, isCounter)).join('\n\n');
}

function readQuote(root: HTMLElement): ShownQuote {
  const parts = partsOf(root, () => true);
  return {
    author: parts.handle,
    url: parts.address?.url ?? null,
    text: readBody(parts.texts),
    links: linksFrom('threads', all(root, 'a[href]'), parts.inText),
    media: mediaIn(root, (element) => parts.inText(element) || isAvatar(element)),
    truncated: hasMore(root),
  };
}

function readPost(root: HTMLElement): ShownPost {
  const quote = root.querySelector<HTMLElement>(POST_BOX);
  const own = (element: Element) => !quote?.contains(element);
  const parts = partsOf(root, own);
  const shownLabels = labels(root, (element) => !own(element) || parts.inText(element) || element.closest('button,[role=button]') !== null);
  return {
    address: parts.address,
    author: { name: parts.handle, handle: parts.handle },
    publishedAt: parts.publishedAt,
    title: null,
    text: readBody(parts.texts),
    article: null,
    links: linksFrom('threads', all(root, 'a[href]').filter(own), parts.inText),
    media: mediaIn(root, (element) => !own(element) || parts.inText(element) || isAvatar(element)),
    quote: quote && readQuote(quote),
    truncated: hasMore(root, (element) => !own(element)),
    promoted: shownLabels.some(isAdLabel),
    expandButton: expandButton(root, POST_BOX),
  };
}

function boxes(): HTMLElement[] {
  const marked = all(document, POST_BOX)
    .filter((element) => !element.parentElement?.closest(POST_BOX) && isShown(element) && element.querySelector('time,a[href*="/post/"]'));
  if (marked.length) return marked;
  const likeable = (element: Element) => all(element, 'svg').some((icon) => (
    LIKE.test(clean(icon.getAttribute('aria-label') ?? icon.getAttribute('title') ?? icon.textContent))
  ));
  return topmost([...new Set(all(document, 'a[href*="/post/"] time').filter(isShown).flatMap((time) => {
    let box = time;
    while (box.parentElement && box.parentElement !== document.body && !likeable(box)) box = box.parentElement;
    return box.parentElement === document.body ? [] : [box];
  }))]);
}

function posts(): ShownPost[] {
  return readEach(boxes(), readPost);
}

export const threads: Platform = { id: 'threads', openedPost, posts };
