export type Shortcut = 'undo' | 'redo' | 'bold' | 'italic';

const LABELS: Record<Shortcut, { mac: string; other: string }> = {
  undo: { mac: '⌘Z', other: 'Ctrl+Z' },
  redo: { mac: '⇧⌘Z', other: 'Ctrl+Y' },
  bold: { mac: '⌘B', other: 'Ctrl+B' },
  italic: { mac: '⌘I', other: 'Ctrl+I' },
};

// External: ProseMirror's keymap binds "Mod" to Cmd when navigator.platform matches this pattern and to Ctrl otherwise.
// https://github.com/ProseMirror/prosemirror-keymap/blob/1.2.3/src/keymap.ts
export function modifierKeys(platform: string): 'mac' | 'other' {
  return /Mac|iP(hone|[oa]d)/u.test(platform) ? 'mac' : 'other';
}

export function shortcutLabel(shortcut: Shortcut, keys: 'mac' | 'other'): string {
  return LABELS[shortcut][keys];
}
