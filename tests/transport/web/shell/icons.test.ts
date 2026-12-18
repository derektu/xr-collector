// Broken, built-in icons render wrong shapes or registered source icons fail to appear.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Icon, registerIcons, SourceIcon, SourceTypeBadge } from '../../../../src/transport/web/shell/icons.js';

describe('icons', () => {
  it('renders the failed icon differently from the file icon', () => {
    const failed = renderToStaticMarkup(createElement(Icon, { name: 'failed', size: 16 }));
    const file = renderToStaticMarkup(createElement(Icon, { name: 'file', size: 16 }));
    expect(failed).toContain('<circle cx="12" cy="12" r="9"');
    expect(failed).not.toBe(file);
  });

  it('renders registered source icons through SourceIcon and SourceTypeBadge and falls back to file for unknown names', () => {
    registerIcons({ 'test-source': createElement('path', { d: 'M1 1L23 23' }) });

    const source = renderToStaticMarkup(createElement(SourceIcon, { name: 'test-source', size: 14, label: 'Test' }));
    expect(source).toContain('M1 1L23 23');
    expect(source).toContain('aria-label="Test"');

    const badge = renderToStaticMarkup(createElement(SourceTypeBadge, { icon: 'test-source' }));
    expect(badge).toContain('type-badge type-test-source');
    expect(badge).toContain('M1 1L23 23');

    const fallback = renderToStaticMarkup(createElement(SourceIcon, { name: 'unregistered-source', size: 16 }));
    expect(fallback).toBe(renderToStaticMarkup(createElement(Icon, { name: 'file', size: 16 })));
  });
});
