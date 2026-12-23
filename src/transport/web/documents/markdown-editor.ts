import {
  Editor, commandsCtx, defaultValueCtx, type CmdKey, editorStateOptionsCtx, editorViewCtx, editorViewOptionsCtx, parserCtx, prosePluginsCtx, rootCtx, schemaCtx, serializerCtx,
} from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { history, redoCommand, undoCommand } from '@milkdown/kit/plugin/history';
import {
  commonmark, createCodeBlockCommand, liftListItemCommand, toggleEmphasisCommand, toggleStrongCommand, turnIntoTextCommand,
  wrapInBulletListCommand, wrapInHeadingCommand, wrapInOrderedListCommand,
} from '@milkdown/kit/preset/commonmark';
import { gfm, toggleStrikethroughCommand } from '@milkdown/kit/preset/gfm';
import type { Node } from '@milkdown/kit/prose/model';
import { EditorState, Plugin } from '@milkdown/kit/prose/state';
import { $prose } from '@milkdown/kit/utils';

export type BlockFormat = 'paragraph' | 'h1' | 'h2' | 'h3' | 'code';
export type ListFormat = 'bullet' | 'ordered' | 'task';
export type MarkFormat = 'bold' | 'italic' | 'strike';
export type EditorAction = 'undo' | 'redo' | BlockFormat | ListFormat | MarkFormat;

export interface ActiveFormats {
  block: BlockFormat | null;
  list: ListFormat | null;
  marks: readonly MarkFormat[];
}

export interface EditorReport {
  edited: boolean;
  active: ActiveFormats;
}

export interface EditorDraft {
  markdown: string;
  markSaved(): void;
}

export interface MarkdownEditor {
  draft(): EditorDraft;
  reset(markdown: string): void;
  run(action: EditorAction): void;
  focus(): void;
  destroy(): void;
}

export const NO_FORMATS: ActiveFormats = { block: null, list: null, marks: [] };

const HEADINGS: Record<number, BlockFormat> = { 1: 'h1', 2: 'h2', 3: 'h3' };
const MARKS: ReadonlyArray<[MarkFormat, string]> = [['bold', 'strong'], ['italic', 'emphasis'], ['strike', 'strike_through']];

export function createMarkdownEditor(root: HTMLElement, markdown: string, report: (state: EditorReport) => void): MarkdownEditor {
  let ctx: Ctx | null = null;
  let destroyed = false;
  let baseline: Node | null = null;
  let pending = markdown;
  let reported = '';

  const send = (state: EditorState) => {
    const next: EditorReport = { edited: baseline !== null && !state.doc.eq(baseline), active: activeFormats(state) };
    const key = JSON.stringify(next);
    if (key === reported) return;
    reported = key;
    report(next);
  };
  const reporter = $prose(() => new Plugin({ view: () => ({ update: (view) => send(view.state) }) }));

  const editor = Editor.make()
    .config((context) => {
      context.set(rootCtx, root);
      context.set(defaultValueCtx, markdown);
      context.update(editorViewOptionsCtx, (options) => ({
        ...options, attributes: { class: 'reader-body', 'data-testid': 'reader-body', 'aria-label': '內文', spellcheck: 'false' },
      }));
    })
    .use(commonmark).use(gfm).use(history).use(reporter);

  void editor.create().then(() => {
    if (destroyed) { void editor.destroy(); return; }
    editor.action((context) => {
      ctx = context;
      if (pending !== markdown) replace(context, pending);
      else baseline = context.get(editorViewCtx).state.doc;
    });
  });

  function replace(context: Ctx, next: string): void {
    const doc = context.get(parserCtx)(next);
    baseline = doc;
    const state = EditorState.create(context.get(editorStateOptionsCtx)({ schema: context.get(schemaCtx), doc, plugins: context.get(prosePluginsCtx) }));
    context.get(editorViewCtx).updateState(state);
    send(state);
  }

  function view() {
    return ctx?.get(editorViewCtx) ?? null;
  }

  return {
    draft: () => {
      const current = view();
      if (!ctx || !current) return { markdown: pending, markSaved: () => undefined };
      const doc = current.state.doc;
      return {
        markdown: ctx.get(serializerCtx)(doc),
        markSaved: () => {
          baseline = doc;
          send(current.state);
        },
      };
    },
    reset: (next) => {
      pending = next;
      if (ctx) replace(ctx, next);
    },
    run: (action) => {
      const current = view();
      if (!ctx || !current) return;
      runAction(ctx, current.state, action);
      current.focus();
    },
    focus: () => view()?.focus(),
    destroy: () => {
      destroyed = true;
      if (ctx) void editor.destroy();
    },
  };
}

function runAction(ctx: Ctx, state: EditorState, action: EditorAction): void {
  const active = activeFormats(state);
  const call: Call = (command, payload) => ctx.get(commandsCtx).call(command, payload);
  switch (action) {
    case 'undo': call(undoCommand.key); return;
    case 'redo': call(redoCommand.key); return;
    case 'bold': call(toggleStrongCommand.key); return;
    case 'italic': call(toggleEmphasisCommand.key); return;
    case 'strike': call(toggleStrikethroughCommand.key); return;
    case 'paragraph': call(turnIntoTextCommand.key); return;
    case 'h1': case 'h2': case 'h3':
      if (active.block === action) call(turnIntoTextCommand.key);
      else call(wrapInHeadingCommand.key, Number(action.slice(1)));
      return;
    case 'code':
      if (active.block === 'code') call(turnIntoTextCommand.key);
      else call(createCodeBlockCommand.key);
      return;
    case 'bullet': case 'ordered': case 'task':
      toggleList(ctx, state, action, call);
  }
}

type Call = <T>(command: CmdKey<T>, payload?: T) => boolean;

function toggleList(ctx: Ctx, state: EditorState, wanted: ListFormat, call: Call): void {
  const at = listAt(state);
  if (wanted === 'task') {
    if (at?.task) {
      markTask(ctx, null);
      return;
    }
    if (at?.container === 'ordered') call(liftListItemCommand.key);
    if (!at || at.container === 'ordered') call(wrapInBulletListCommand.key);
    markTask(ctx, false);
    return;
  }
  if (at?.task) markTask(ctx, null);
  else if (at?.container === wanted) { call(liftListItemCommand.key); return; }
  if (at?.container === wanted) return;
  if (at) call(liftListItemCommand.key);
  call(wanted === 'ordered' ? wrapInOrderedListCommand.key : wrapInBulletListCommand.key);
}

function markTask(ctx: Ctx, checked: boolean | null): void {
  const view = ctx.get(editorViewCtx);
  const { $from } = view.state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    if (node.type.name !== 'list_item') continue;
    view.dispatch(view.state.tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, checked }));
    return;
  }
}

function activeFormats(state: EditorState): ActiveFormats {
  const { $from, from, to, empty } = state.selection;
  const parent = $from.parent;
  const level = Number(parent.attrs.level);
  const block = parent.type.name === 'paragraph' ? 'paragraph'
    : parent.type.name === 'code_block' ? 'code'
      : parent.type.name === 'heading' ? HEADINGS[level] ?? null : null;
  const at = listAt(state);
  const list: ListFormat | null = at === null ? null : at.task ? 'task' : at.container;
  const marks = MARKS.filter(([, name]) => {
    const type = state.schema.marks[name];
    if (!type) return false;
    return empty ? type.isInSet(state.storedMarks ?? $from.marks()) !== undefined : state.doc.rangeHasMark(from, to, type);
  }).map(([format]) => format);
  return { block, list, marks };
}

function listAt(state: EditorState): { container: 'bullet' | 'ordered'; task: boolean } | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 1; depth -= 1) {
    const item = $from.node(depth);
    if (item.type.name !== 'list_item') continue;
    const container = $from.node(depth - 1).type.name === 'ordered_list' ? 'ordered' : 'bullet';
    return { container, task: item.attrs.checked !== null };
  }
  return null;
}
