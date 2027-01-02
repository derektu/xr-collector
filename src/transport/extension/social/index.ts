import { deadline } from '../deadline.js';
import type { Scripting } from '../scripting.js';
import { APPEAR_TIMEOUT_MS, EXPAND_TIMEOUT_MS } from './limits.js';
import type {} from './page-reader.js';
import type { PagePosts, PostReading } from './post.js';
import { platformAt } from './sites.js';

export type { PostSummary } from './post.js';

const PAGE_SCRIPT = 'social-posts.js';
const ANSWER_MARGIN_MS = 1500;

export async function postsInTab(scripting: Scripting, tab: { tabId: number; url: string }): Promise<PagePosts | null> {
  if (!platformAt(new URL(tab.url).hostname)) return null;
  const nothing: PagePosts = { posts: [], openedId: null };
  const answer = inPage(scripting, tab.tabId, () => globalThis.xrCollectorPosts?.posts(), []);
  return await answerWithin(APPEAR_TIMEOUT_MS + ANSWER_MARGIN_MS, answer) ?? nothing;
}

export async function readPostInTab(scripting: Scripting, tabId: number, id: string): Promise<PostReading> {
  try {
    const answer = inPage(scripting, tabId, readInPage, [id]);
    return await answerWithin(APPEAR_TIMEOUT_MS + EXPAND_TIMEOUT_MS + ANSWER_MARGIN_MS, answer) ?? { outcome: 'moved' };
  } catch {
    return { outcome: 'moved' };
  }
}

async function readInPage(id: string): Promise<PostReading | undefined> {
  try {
    return await globalThis.xrCollectorPosts?.read(id);
  } catch {
    return { outcome: 'unreadable' };
  }
}

// External: a page left for another can be frozen in the back/forward cache, and a script still running in it then never answers.
function answerWithin<T>(ms: number, answer: Promise<T | undefined>): Promise<T | undefined> {
  const limit = deadline(ms);
  return Promise.race([answer, new Promise<undefined>((resolve) => {
    limit.addEventListener('abort', () => resolve(undefined), { once: true });
  })]);
}

async function inPage<T, A extends unknown[]>(
  scripting: Scripting, tabId: number, func: (...args: A) => T | Promise<T>, args: A,
): Promise<T | undefined> {
  const target = { tabId };
  await scripting.executeScript({ target, files: [PAGE_SCRIPT] });
  const [answer] = await scripting.executeScript({ target, func, args });
  return answer?.result;
}
