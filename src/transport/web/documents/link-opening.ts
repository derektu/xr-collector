export type ModifierKeys = 'mac' | 'other';

export interface ClickModifiers {
  metaKey: boolean;
  ctrlKey: boolean;
}

const OPENED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

export function opensLinks(event: ClickModifiers, keys: ModifierKeys): boolean {
  return keys === 'mac' ? event.metaKey : event.ctrlKey;
}

export function linkToOpen(href: string | null, event: ClickModifiers, keys: ModifierKeys): string | null {
  if (!href || !opensLinks(event, keys)) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  return OPENED_PROTOCOLS.has(url.protocol) ? url.href : null;
}

export function openHint(href: string | null, keys: ModifierKeys): string | null {
  if (linkToOpen(href, { metaKey: true, ctrlKey: true }, keys) === null) return null;
  return keys === 'mac' ? '⌘＋點擊開啟' : 'Ctrl＋點擊開啟';
}

export function isModifierKey(key: string, keys: ModifierKeys): boolean {
  return key === (keys === 'mac' ? 'Meta' : 'Control');
}
