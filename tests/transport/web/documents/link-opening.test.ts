// Broken, a link in a document opens on a plain click while editing, does not open with ⌘ or Ctrl,
// hands the system an address that is not a web page, or its hover card offers a click that opens nothing.
import { describe, expect, it } from 'vitest';
import { linkToOpen, openHint } from '../../../../src/transport/web/documents/link-opening.js';

const NONE = { metaKey: false, ctrlKey: false };
const META = { metaKey: true, ctrlKey: false };
const CTRL = { metaKey: false, ctrlKey: true };

describe('which link click opens the link in the browser', () => {
  it.each([
    ['⌘ on a Mac', 'https://news.example/a', META, 'mac', 'https://news.example/a'],
    ['Ctrl elsewhere', 'http://news.example/a', CTRL, 'other', 'http://news.example/a'],
    ['a plain click on a Mac, which keeps editing', 'https://news.example/a', NONE, 'mac', null],
    ['a plain click elsewhere, which keeps editing', 'https://news.example/a', NONE, 'other', null],
    ['Ctrl on a Mac, which is the context-menu click there', 'https://news.example/a', CTRL, 'mac', null],
    ['⌘ (Windows key) elsewhere', 'https://news.example/a', META, 'other', null],
    ['a mailto address, which the desktop app does not hand out', 'mailto:a@news.example', META, 'mac', null],
    ['a javascript address', 'javascript:alert(1)', META, 'mac', null],
    ['a file address', 'file:///etc/passwd', META, 'mac', null],
    ['a relative address the document should not hold', '/a', META, 'mac', null],
    ['a link without an address', null, META, 'mac', null],
  ] as const)('%s', (_case, href, modifiers, keys, opened) => {
    expect(linkToOpen(href, modifiers, keys)).toBe(opened);
  });
});

describe('the hint under a hovered link', () => {
  it.each([
    ['a web link on a Mac', 'https://news.example/a', 'mac', '⌘＋點擊開啟'],
    ['a web link elsewhere', 'http://news.example/a', 'other', 'Ctrl＋點擊開啟'],
    ['a mailto link, which no click opens', 'mailto:a@news.example', 'mac', null],
    ['a relative link, which no click opens', '/a', 'other', null],
  ] as const)('%s: the hint shows only when a click can open the link', (_case, href, keys, hint) => {
    expect(openHint(href, keys)).toBe(hint);
  });
});
