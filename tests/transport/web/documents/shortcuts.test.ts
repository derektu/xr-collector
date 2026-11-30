// Broken, a toolbar tooltip names a key the editor does not bind on that platform: ⌘ on Windows or Ctrl on a Mac.
import { describe, expect, it } from 'vitest';
import { modifierKeys, shortcutLabel, type Shortcut } from '../../../../src/transport/web/documents/shortcuts.js';

describe('toolbar shortcut labels', () => {
  it.each<[string, Record<Shortcut, string>]>([
    ['MacIntel', { undo: '⌘Z', redo: '⇧⌘Z', bold: '⌘B', italic: '⌘I' }],
    ['Win32', { undo: 'Ctrl+Z', redo: 'Ctrl+Y', bold: 'Ctrl+B', italic: 'Ctrl+I' }],
    ['Linux x86_64', { undo: 'Ctrl+Z', redo: 'Ctrl+Y', bold: 'Ctrl+B', italic: 'Ctrl+I' }],
  ])('names the keys the editor binds on %s', (platform, labels) => {
    const keys = modifierKeys(platform);
    const shown = Object.fromEntries((Object.keys(labels) as Shortcut[]).map((shortcut) => [shortcut, shortcutLabel(shortcut, keys)]));
    expect(shown).toEqual(labels);
  });
});
