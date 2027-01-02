// Broken, a saved post misses the parts its author wrote right before or after it, or takes in replies, ads and
// other threads; parts already read get lost or change order when the page redraws its list.
import { describe, expect, it } from 'vitest';
import { mergeOrder, threadAround, type ThreadPost } from '../../../src/transport/extension/social/thread.js';

const post = (key: string, handle: string | null, promoted = false): ThreadPost => ({ key, handle, promoted });
const around = (posts: ThreadPost[], key: string) => {
  const thread = threadAround(posts, key);
  return thread && { parts: thread.parts.map((part) => part.key), above: thread.above?.key ?? null };
};

describe('the posts saved with the opened one', () => {
  it('takes the neighbours by the same author and stops at anyone else, on both sides', () => {
    const posts = [
      post('earlier', 'author'), post('asked', 'reader'),
      post('first', 'Author'), post('opened', 'author'), post('last', 'author'),
      post('reply', 'reader'), post('answer', 'author'),
    ];
    expect(around(posts, 'opened')).toEqual({ parts: ['first', 'opened', 'last'], above: 'asked' });
    expect(around(posts, 'first')).toEqual({ parts: ['first', 'opened', 'last'], above: 'asked' });
    expect(around(posts, 'answer')).toEqual({ parts: ['answer'], above: 'reply' });
    expect(around(posts, 'elsewhere')).toBeNull();
  });

  it('looks past ads and recommendations, even by the same author, but keeps an opened post marked as one', () => {
    const posts = [post('ad', 'brand', true), post('opened', 'author', true), post('ad-2', 'brand', true), post('next', 'author'), post('recommended', 'author', true)];
    expect(around(posts, 'opened')).toEqual({ parts: ['opened', 'next'], above: null });
  });

  it('does not join posts whose authors could not be read', () => {
    expect(around([post('opened', null), post('next', null)], 'opened')).toEqual({ parts: ['opened'], above: null });
  });
});

describe('the order of posts across redraws of a page', () => {
  it('keeps posts that left the page in place and puts new ones beside the neighbours they appeared with', () => {
    expect(mergeOrder(['a', 'b', 'd'], ['b', 'c', 'd', 'e'])).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(mergeOrder(['c', 'd'], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c', 'd']);
    expect(mergeOrder(['a', 'b'], ['x', 'y'])).toEqual(['a', 'b']);
  });
});
