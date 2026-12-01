// Broken, subscribing to a site page finds no feed or the wrong one, and the add dialog misses that a
// pasted address is a feed or that a page offers one.
import { describe, expect, it } from 'vitest';
import { findFeedLinks, looksLikeFeed } from '../../../src/domain/content/index.js';
import { atom, page, rss2 } from '../../support/synthetic-feeds.js';

describe('the feeds of a page', () => {
  it('finds the feeds a page announces, relative addresses resolved against the page or its base', () => {
    expect(findFeedLinks(page('站', [{ href: '/feed.xml' }, { href: 'atom.xml', type: 'application/atom+xml' }, { href: '/feed.xml' }]), 'https://example.com/blog/'))
      .toEqual(['https://example.com/feed.xml', 'https://example.com/blog/atom.xml']);
    expect(findFeedLinks('<html><head><base href="https://cdn.example/x/"><link rel="alternate" type="application/rss+xml" href="f.xml"></head></html>', 'https://example.com/'))
      .toEqual(['https://cdn.example/x/f.xml']);
    expect(findFeedLinks('<html><head><link rel="stylesheet" href="a.css"><link rel="alternate" type="text/html" href="/en"></head></html>', 'https://example.com/')).toEqual([]);
  });

  it('tells a feed from a web page', () => {
    expect(looksLikeFeed(rss2('站', []))).toBe(true);
    expect(looksLikeFeed(atom('站', []))).toBe(true);
    expect(looksLikeFeed('<!doctype html><html><head></head></html>')).toBe(false);
  });
});
