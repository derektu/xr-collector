import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Rule, SourceCode } from 'eslint';
import type { Comment, Node } from 'estree';
import { ENTRIES, importsOf, LAYERS, moduleOf } from '../source-structure.js';

const LICENSE_PATTERN = /^[\s*]*SPDX-License-Identifier:/u;
const TOOL_DIRECTIVE_PATTERN = /^\s*prettier-ignore(\s|$)/u;
const TRIPLE_SLASH_PATTERN = /^\/\s*<reference\s/u;
const EXTERNAL_PATTERN = /^\s*External:/u;

const MESSAGES = {
  comment:
    'Code carries no comments. Explain our own code by renaming, extracting a function, adding a type or writing a test; put design reasoning in docs/. A fact about another system (a dependency, platform or protocol) that the code must follow is a `// External:` comment. See docs/code-guidelines.md, section Comment.',
  testComment:
    'A test file carries one header comment before the code, saying what breaks for the user (or the developer) when the test fails. Put the reason for a case in its `it` name, explain setup by naming a helper, and put a fact about another system in a `// External:` comment. See docs/code-guidelines.md, section Comment.',
  docComment:
    'A /** */ doc comment goes only on or inside a top-level exported declaration of a public file (outside function bodies): a file under src/shared, a module entry (index.ts, declarations.ts, server-entries.ts) or a file an entry re-exports with `export … from`; in tests, a file under tests/support. Elsewhere, rename or add a type so the code explains itself, or move the contract to docs/. See docs/code-guidelines.md, section Comment.',
} as const;

type MessageId = keyof typeof MESSAGES;
type TreeNode = Node & { parent?: TreeNode };

const EXPORT_DECLARATIONS = new Set(['ExportNamedDeclaration', 'ExportDefaultDeclaration']);
const FUNCTION_SCOPES = new Set([
  'BlockStatement',
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'StaticBlock',
]);

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const publicFilesByRoot = new Map<string, Set<string>>();

function entryFiles(root: string): string[] {
  return LAYERS.filter((layer) => layer !== 'shared').flatMap((layer) => {
    const layerDirectory = path.join(root, 'src', layer);
    if (!existsSync(layerDirectory)) return [];
    return readdirSync(layerDirectory, { withFileTypes: true })
      .filter((module) => module.isDirectory())
      .flatMap((module) => ENTRIES.map((entry) => `src/${layer}/${module.name}/${entry.file}`))
      .filter((file) => existsSync(path.join(root, file)));
  });
}

function publicFiles(root: string): Set<string> {
  const cached = publicFilesByRoot.get(root);
  if (cached) return cached;
  const found = new Set<string>();
  const pending = entryFiles(root);
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (found.has(file)) continue;
    found.add(file);
    for (const edge of importsOf(file, root)) {
      if (edge.reExport && edge.target && existsSync(path.join(root, edge.target))) pending.push(edge.target);
    }
  }
  publicFilesByRoot.set(root, found);
  return found;
}

export function isPublicFile(root: string, file: string): boolean {
  const relative = repoPath(root, file);
  if (relative.startsWith('tests/')) return relative.startsWith('tests/support/');
  if (moduleOf(relative) === 'shared') return true;
  return publicFiles(root).has(relative);
}

function isBeforeCode(comment: Comment, sourceCode: SourceCode): boolean {
  const firstToken = sourceCode.ast.tokens[0];
  return !firstToken || (comment.range?.[1] ?? 0) <= firstToken.range[0];
}

function repoPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

function documentedNode(comment: Comment, sourceCode: SourceCode): TreeNode | null {
  const start = sourceCode.getTokenAfter(comment, { includeComments: true })?.range?.[0];
  if (start === undefined) return null;
  let node = sourceCode.getNodeByRangeIndex(start) as TreeNode | null;
  while (node?.parent && node.parent.type !== 'Program' && node.parent.range?.[0] === start) node = node.parent;
  return node;
}

function documentsPublicDeclaration(comment: Comment, sourceCode: SourceCode): boolean {
  for (let current: TreeNode | undefined = documentedNode(comment, sourceCode) ?? undefined; current; current = current.parent) {
    if (EXPORT_DECLARATIONS.has(current.type)) return current.parent?.type === 'Program';
    if (FUNCTION_SCOPES.has(current.type)) return false;
  }
  return false;
}

function startsItsLine(comment: Comment, sourceCode: SourceCode): boolean {
  const start = comment.loc?.start;
  return start !== undefined && sourceCode.lines[start.line - 1]!.slice(0, start.column).trim() === '';
}

function continuesExternalComment(comment: Comment, previous: Comment | undefined, sourceCode: SourceCode): boolean {
  if (previous?.type !== 'Line' || !previous.loc || !comment.loc) return false;
  return comment.loc.start.line === previous.loc.end.line + 1
    && startsItsLine(previous, sourceCode)
    && startsItsLine(comment, sourceCode);
}

export const commentPolicy: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Allow only license headers, doc comments on public declarations, `// External:` comments and tool directives' },
    messages: MESSAGES,
    schema: [],
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const publicFile = isPublicFile(REPO_ROOT, context.filename);
    const testFile = repoPath(REPO_ROOT, context.filename).startsWith('tests/');
    const externalRuns = new Set<Comment>();

    function violation(comment: Comment, previous: Comment | undefined): MessageId | null {
      if (TOOL_DIRECTIVE_PATTERN.test(comment.value)) return null;
      if (comment.type === 'Line' && TRIPLE_SLASH_PATTERN.test(comment.value)) return null;
      if (isBeforeCode(comment, sourceCode) && LICENSE_PATTERN.test(comment.value)) return null;
      if (comment.type === 'Block' && comment.value.startsWith('*')) {
        return publicFile && documentsPublicDeclaration(comment, sourceCode) ? null : 'docComment';
      }
      if (comment.type === 'Line' && EXTERNAL_PATTERN.test(comment.value)) {
        externalRuns.add(comment);
        return null;
      }
      if (previous && externalRuns.has(previous) && continuesExternalComment(comment, previous, sourceCode)) {
        externalRuns.add(comment);
        return null;
      }
      if (testFile) return comment.type === 'Line' && isBeforeCode(comment, sourceCode) ? null : 'testComment';
      return 'comment';
    }

    return {
      'Program:exit'() {
        let previous: Comment | undefined;
        for (const comment of sourceCode.getAllComments()) {
          const messageId = violation(comment, previous);
          if (messageId && comment.loc) context.report({ loc: comment.loc, messageId });
          previous = comment;
        }
      },
    };
  },
};
