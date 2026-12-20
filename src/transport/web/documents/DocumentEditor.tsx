import { useCallback, useState, type ReactNode, type RefObject } from 'react';
import { Icon } from '../shell/icons.js';
import { ReaderLinks } from './ReaderLinks.js';
import { modifierKeys, shortcutLabel, type Shortcut } from './shortcuts.js';
import { createMarkdownEditor, NO_FORMATS, type ActiveFormats, type EditorAction, type MarkdownEditor } from './markdown-editor.js';

interface ToolbarButton {
  action: EditorAction;
  label: string;
  face: ReactNode;
  shortcut?: Shortcut;
}

const TOOLBAR: ReadonlyArray<readonly ToolbarButton[]> = [
  [
    { action: 'undo', label: '復原', face: <Icon name="undo" size={17} />, shortcut: 'undo' },
    { action: 'redo', label: '重做', face: <Icon name="redo" size={17} />, shortcut: 'redo' },
  ],
  [
    { action: 'paragraph', label: '內文', face: '內文' },
    { action: 'h1', label: 'H1', face: 'H1' },
    { action: 'h2', label: 'H2', face: 'H2' },
    { action: 'h3', label: 'H3', face: 'H3' },
  ],
  [
    { action: 'bold', label: '粗體', face: <b>B</b>, shortcut: 'bold' },
    { action: 'italic', label: '斜體', face: <i>I</i>, shortcut: 'italic' },
    { action: 'strike', label: '刪除線', face: <s>S</s> },
  ],
  [
    { action: 'bullet', label: '項目符號清單', face: <Icon name="bullet-list" size={17} /> },
    { action: 'ordered', label: '編號清單', face: <Icon name="ordered-list" size={17} /> },
    { action: 'task', label: '核取清單', face: <Icon name="task-list" size={17} /> },
  ],
  [
    { action: 'code', label: '程式碼區塊', face: <Icon name="code" size={17} /> },
  ],
];

function pressed(active: ActiveFormats, action: EditorAction): boolean | undefined {
  switch (action) {
    case 'undo': case 'redo': return undefined;
    case 'paragraph': return active.block === 'paragraph' && active.list === null;
    case 'h1': case 'h2': case 'h3': case 'code': return active.block === action;
    case 'bold': case 'italic': case 'strike': return active.marks.includes(action);
    case 'bullet': case 'ordered': case 'task': return active.list === action;
  }
}

export function DocumentEditor({ markdown, editor, onEdited }: {
  markdown: string;
  editor: RefObject<MarkdownEditor | null>;
  onEdited: (edited: boolean) => void;
}) {
  const [active, setActive] = useState<ActiveFormats>(NO_FORMATS);
  const [keys] = useState(() => modifierKeys(navigator.platform));
  const [initial] = useState(() => ({ markdown, editor, onEdited }));
  const mount = useCallback((element: HTMLDivElement | null) => {
    if (!element) return undefined;
    const created = createMarkdownEditor(element, initial.markdown, (report) => {
      setActive(report.active);
      initial.onEdited(report.edited);
    });
    initial.editor.current = created;
    return () => {
      created.destroy();
      if (initial.editor.current === created) initial.editor.current = null;
    };
  }, [initial]);

  return <div className="reader-sheet">
    <div className="editor-toolbar" role="toolbar" aria-label="內文格式" data-testid="editor-toolbar">
      {TOOLBAR.map((group, index) => <span key={group[0]?.action ?? index} className="toolbar-group">
        {index > 0 ? <span className="toolbar-separator" aria-hidden="true" /> : null}
        {group.map((button) => {
          const on = pressed(active, button.action);
          return <button key={button.action} type="button" className={on ? 'toolbar-button active' : 'toolbar-button'}
            aria-label={button.label} aria-pressed={on} title={button.shortcut ? `${button.label} ${shortcutLabel(button.shortcut, keys)}` : button.label}
            onMouseDown={(event) => event.preventDefault()} onClick={() => editor.current?.run(button.action)}
            data-testid={`format-${button.action}`}>{button.face}</button>;
        })}
      </span>)}
    </div>
    <ReaderLinks><div ref={mount} className="reader-sheet-body" /></ReaderLinks>
  </div>;
}
