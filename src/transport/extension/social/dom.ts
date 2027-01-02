import type { PostLink, PostPlatform, ShownMedia, ShownPost } from './post.js';
import { belongsTo } from './sites.js';

type Skip = (element: Element) => boolean;

const MORE = /^(?:…|\.\.\.)?\s*(?:see more|show more|read more|more|查看更多|顯示更多|展開|更多|もっと見る)$/iu;
const EXPAND = /^(?:…|\.\.\.)?\s*(?:see more|show more|查看更多|顯示更多|展開|もっと見る)$/iu;
const AD = /^(?:ad|ads|promoted|sponsored|廣告|推廣|贊助|贊助內容|赞助内容)$/iu;
const REPOST = /reposted|已轉發|轉發了|轉發過|轉推|已轉貼|轉貼了/iu;
const PINNED = /^(?:pinned|pinned post|已置頂|置頂|置頂貼文|已釘選|釘選)$/iu;
const CAPTION = /^(?:author|作者|·|\d+\s*\/\s*\d+|translate|翻譯|查看翻譯|see translation|尚無回覆|還沒有回覆|no replies yet)$/iu;
const RECOMMENDATIONS = /^(?:discover more|more posts|more from|探索更多|更多貼文|推薦貼文|related threads|相關串文)/iu;
const TRACKING = /^(?:fbclid|__cft__(?:\[|%5B).*|__tn__|xmt|slof)$/iu;
const REDIRECTOR = /^lm?\.(?:facebook|threads|instagram)\.(?:com|net)$/u;
const ADDRESS_TEXT = /^(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#…]|\.{3}|$)/iu;
const ELLIPSIS = /…|\.{3}/u;
const VIDEO_COVER = /\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//u;
const READABLE_WIDTH = 1080;

export const isAdLabel = (text: string) => AD.test(text);
export const isRepostLabel = (text: string) => REPOST.test(text);
export const isPinnedLabel = (text: string) => PINNED.test(text);
export const isCaption = (text: string) => CAPTION.test(text);
export const isMoreLabel = (text: string) => MORE.test(text);

export function all(root: ParentNode, selector: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)];
}

export function clean(text: string | null | undefined): string {
  return (text ?? '').replace(/[\u200b-\u200d\u2060\ufeff](?!\p{Extended_Pictographic})/gu, '').replace(/\s+/gu, ' ').trim();
}

export function topmost(elements: readonly HTMLElement[]): HTMLElement[] {
  return elements.filter((element) => !elements.some((other) => other !== element && other.contains(element)));
}

export function follows(first: Node, second: Node): boolean {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

export function isShown(element: Element): boolean {
  return element.checkVisibility() || [...element.children].some((child) => child.checkVisibility());
}

function frontmost(posts: readonly HTMLElement[]): HTMLElement[] {
  const inDialog = posts.filter((post) => post.closest('[role=dialog]'));
  return inDialog.length ? inDialog : [...posts];
}

export function resolve(address: string | null | undefined): URL | null {
  return address && URL.canParse(address, location.href) ? new URL(address, location.href) : null;
}

export function pathOf(link: Element): string {
  return resolve(link.getAttribute('href'))?.pathname ?? '';
}

export function instant(time: string | number): string | null {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function textNodes(root: Node): { text: Text; parent: HTMLElement }[] {
  const nodes: { text: Text; parent: HTMLElement }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const { currentNode } = walker;
    const parent = currentNode.parentElement;
    if (currentNode instanceof Text && parent && !parent.closest('svg')) nodes.push({ text: currentNode, parent });
  }
  return nodes;
}

export function words(root: Node): string {
  return clean(textNodes(root).map(({ text }) => text.data).join(''));
}

export function labels(root: Element, skip: Skip): string[] {
  const texts = textNodes(root).filter(({ parent }) => !skip(parent)).map(({ parent }) => clean(parent.textContent));
  return [...new Set(texts)].filter((text) => text && text.length < 80);
}

function recommendationHeading(): HTMLElement | null {
  return all(document, 'h1,h2,[role=heading]').find((heading) => RECOMMENDATIONS.test(clean(heading.textContent)) && !heading.closest('[hidden]')) ?? null;
}

function isButton(element: Element): boolean {
  return element.tagName === 'BUTTON' || element.getAttribute('role') === 'button';
}

export function hasMore(root: Element, skip: Skip = () => false): boolean {
  return all(root, 'button,[role=button],[data-testid="tweet-text-show-more-link"],a')
    .some((element) => !skip(element) && isMoreLabel(words(element)));
}

export function expandButton(root: Element, nestedPost: string): HTMLElement | null {
  const own = (element: HTMLElement) => {
    const post = element.closest(nestedPost);
    return !(post && post !== root && root.contains(post))
      && !element.closest('a[href],[role=menu],[role=group]') && !element.querySelector('a[href]');
  };
  return all(root, 'button,[role=button]').find((element) => EXPAND.test(words(element)) && own(element)) ?? null;
}

function linkTarget(link: HTMLElement): URL | null {
  let target = resolve(link.getAttribute('href'));
  if (target && REDIRECTOR.test(target.hostname)) target = resolve(target.searchParams.get('u'));
  if (!target || !/^https?:$/u.test(target.protocol)) return null;
  const parameters = target.search.slice(1).split('&').filter(Boolean);
  const kept = parameters.filter((parameter) => !TRACKING.test(parameter.split('=')[0] ?? ''));
  if (kept.length < parameters.length) target.search = kept.join('&');
  return target;
}

function fullAddress(link: HTMLElement): string | null {
  const shown = clean(link.textContent);
  const target = ADDRESS_TEXT.test(shown) ? linkTarget(link) : null;
  if (!target) return null;
  if (target.hostname !== 't.co') return target.href;
  // External: X links go through t.co. Its page can still hold the whole address as the link's title, or as the
  // link's text with the left-out pieces in spans of font size 0.
  const hidesPieces = all(link, 'span').some((span) => !span.children.length && clean(span.textContent) && getComputedStyle(span).fontSize === '0px');
  const whole = [hidesPieces ? shown.replace(/(?:…|\.{3})$/u, '') : '', link.title]
    .find((text) => /^https?:\/\/\S+$/u.test(text) && !ELLIPSIS.test(text));
  return whole ?? (ELLIPSIS.test(shown) ? target.href : null);
}

export function linksFrom(platform: PostPlatform, anchors: readonly HTMLElement[], inText: Skip): PostLink[] {
  const found = new Map<string, PostLink>();
  for (const anchor of anchors) {
    const target = linkTarget(anchor);
    if (!target || belongsTo(platform, target.hostname)) continue;
    const url = fullAddress(anchor) ?? target.href;
    const lines = inText(anchor) ? [clean(anchor.textContent)] : textNodes(anchor).map(({ text }) => clean(text.data));
    const title = lines.find((line) => line && !ADDRESS_TEXT.test(line.replace(/^(?:from|來自)\s+/iu, ''))) ?? null;
    found.set(url, { url, title: found.get(url)?.title ?? title });
  }
  return [...found.values()];
}

function isLarge(element: Element): boolean {
  const { width, height } = element.getBoundingClientRect();
  return width >= 80 && height >= 60;
}

export function readText(root: Element, skip: Skip = () => false): string {
  let text = '';
  const startLine = () => { if (text && !text.endsWith('\n')) text += '\n'; };
  const walk = (node: Node): void => {
    if (node instanceof Text) {
      const keepsSpaces = node.parentElement && /^(?:pre|break-spaces)/u.test(getComputedStyle(node.parentElement).whiteSpace);
      text += keepsSpaces ? node.data : node.data.replace(/\s+/gu, ' ');
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.tagName === 'BR') { text += '\n'; return; }
    if (node instanceof HTMLImageElement) { if (!isLarge(node)) text += node.alt; return; }
    if (/^(?:script|style|svg|video)$/iu.test(node.tagName)) return;
    if ((node !== root && isButton(node)) || skip(node)) return;
    if (node instanceof HTMLAnchorElement) {
      if (isMoreLabel(clean(node.textContent))) return;
      const address = fullAddress(node);
      if (address) { text += address; return; }
    }
    const { display } = getComputedStyle(node);
    if (display === 'none') return;
    if (node !== root && display.startsWith('inline-')) {
      const before = text;
      text = '';
      node.childNodes.forEach(walk);
      text = before + text.replace(/^\n+|\n+$/gu, '');
      return;
    }
    const isBlock = node !== root && /^(?:block|flex|grid|list-item)$/u.test(display);
    if (isBlock) startLine();
    node.childNodes.forEach(walk);
    if (isBlock) startLine();
  };
  walk(root);
  return text.replace(/\u00a0/gu, ' ').replace(/[ \t]+\n/gu, '\n').replace(/\n[ \t]+/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function pictureAddress(image: HTMLImageElement): string {
  const sizes = [...(image.getAttribute('srcset') ?? '').matchAll(/(https?:\S+?)\s+(\d+)w/gu)]
    .map(([, url = '', width]) => ({ url, width: Number(width) }))
    .sort((a, b) => a.width - b.width);
  const chosen = sizes.find(({ width }) => width >= READABLE_WIDTH) ?? sizes.at(-1);
  const src = chosen?.url ?? (image.currentSrc || image.src);
  const address = resolve(src);
  // External: pbs.twimg.com serves a picture under /media/ in the size its `name` parameter asks for.
  if (address?.hostname === 'pbs.twimg.com' && address.pathname.startsWith('/media/') && address.searchParams.has('name')) {
    address.searchParams.set('name', 'large');
    return address.href;
  }
  return src;
}

// External: the address of one picture changes its size and signature parameters between loads, but not its path.
function pictureKey(src: string): string | null {
  return resolve(src)?.pathname ?? null;
}

export function pictureKeys(root: HTMLElement): string[] {
  const images = root instanceof HTMLImageElement ? [root] : [...root.querySelectorAll('img')];
  return images.flatMap((image) => pictureKey(pictureAddress(image)) ?? []);
}

export function mediaIn(root: Element, skip: Skip): ShownMedia[] {
  const found = [...root.querySelectorAll<HTMLImageElement | HTMLVideoElement>('img,video')].filter((element) => !skip(element));
  const videos = found.filter((element) => element instanceof HTMLVideoElement);
  const images = found.filter((element) => element instanceof HTMLImageElement);
  const media: ShownMedia[] = [];
  const counted = new Set<Element>();
  const add = (item: ShownMedia) => { if (!media.some(({ key }) => key === item.key)) media.push(item); };
  const addVideo = (cover: string) => {
    add({ kind: 'video', key: `video:${pictureKey(cover) ?? media.filter(({ kind }) => kind === 'video').length}`, src: cover });
  };
  for (const element of found) {
    if (counted.has(element)) continue;
    const video = element instanceof HTMLVideoElement ? element : videos.find((other) => isLarge(element) && covers(other, element));
    if (video) {
      if (counted.has(video)) continue;
      const overlays = images.filter((image) => isLarge(image) && covers(video, image));
      for (const shown of [video, ...overlays]) counted.add(shown);
      const poster = video.poster.startsWith('https:') ? video.poster : '';
      addVideo(poster || (overlays[0] ? pictureAddress(overlays[0]) : ''));
      continue;
    }
    if (!(element instanceof HTMLImageElement) || !isLarge(element)) continue;
    const src = pictureAddress(element);
    if (isVideoCover(src)) addVideo(src);
    else add({ kind: 'image', key: pictureKey(src) ?? `image:${media.length}`, src });
  }
  return media;
}

// External: X shows a video as its cover picture alone until the player has loaded.
export function isVideoCover(src: string): boolean {
  return VIDEO_COVER.test(src);
}

function covers(video: HTMLVideoElement, image: HTMLImageElement): boolean {
  const own = video.getBoundingClientRect();
  const a = own.width > 0 && own.height > 0 ? own : (video.parentElement ?? video).getBoundingClientRect();
  const b = image.getBoundingClientRect();
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return width > 0 && height > 0 && width * height > b.width * b.height * 0.6;
}

const UNREADABLE_POST: ShownPost = {
  address: null, author: { name: null, handle: null }, publishedAt: null, title: null, text: '', article: null, links: [], media: [],
  quote: null, truncated: false, promoted: false, expandButton: null,
};

export function readEach(elements: readonly HTMLElement[], read: (element: HTMLElement) => ShownPost): ShownPost[] {
  const recommendations = recommendationHeading();
  return frontmost(elements).map((element) => {
    const isRecommended = recommendations !== null && follows(recommendations, element);
    try {
      const post = read(element);
      return { ...post, promoted: post.promoted || isRecommended };
    } catch {
      return { ...UNREADABLE_POST, promoted: isRecommended };
    }
  });
}

export function nextChange(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      observer.disconnect();
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const observer = new MutationObserver(finish);
    observer.observe(document, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'href', 'src'],
    });
    signal.addEventListener('abort', finish);
    if (signal.aborted) finish();
  });
}
