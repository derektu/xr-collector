import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * The layers, from the bottom up: each is a folder directly under `src`, and each folder under a layer is
 * one module of it, such as `domain/jobs`, with every file below that folder.
 */
export const LAYERS = ['shared', 'domain', 'app', 'transport', 'desktop'] as const;

interface Entry {
  file: string;
  importers?: readonly string[];
}

/**
 * The entries of a module. `index.ts` is the default entry; `declarations.ts` exports Web-safe
 * declarations for modules whose `index.ts` carries Node code; `server-entries.ts` is restricted to
 * `app/plugins`. `shared` has no entry: each of its files is imported by name.
 */
export const ENTRIES: readonly Entry[] = [
  { file: 'index.ts' },
  { file: 'declarations.ts' },
  { file: 'server-entries.ts', importers: ['app/plugins'] },
];

const LAYER_FOLDERS = new Set<string>(LAYERS);

/** The module of a repo path under `src`, such as `domain/jobs`; null outside a module. */
export function moduleOf(file: string): string | null {
  const parts = file.split('/');
  if (parts[0] !== 'src' || !LAYER_FOLDERS.has(parts[1]!)) return null;
  if (parts[1] === 'shared') return parts.length > 3 ? 'shared' : null;
  return parts.length > 3 ? `${parts[1]}/${parts[2]}` : null;
}

export interface SourceImport {
  from: string;
  target: string | null;
  typeOnly: boolean;
  reExport: boolean;
  names: readonly string[];
}

export interface ModuleExports {
  names: readonly string[];
  wildcards: readonly string[];
}

function resolve(root: string, from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  let base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  if (base.startsWith('dist/node/')) base = `src/${base.slice('dist/node/'.length)}`;
  const stem = base.replace(/\.(?:js|jsx|cjs|mjs)$/u, '');
  const candidates = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.cts`, `${stem}/index.ts`, `${stem}/index.tsx`];
  return candidates.find((file) => {
    const absolute = path.join(root, file);
    return existsSync(absolute) && statSync(absolute).isFile();
  }) ?? base;
}

function leftmostIdentifier(name: ts.EntityName): string {
  let current = name;
  while (ts.isQualifiedName(current)) current = current.left;
  return current.text;
}

function collectBindingNames(binding: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(binding)) {
    out.push(binding.text);
    return;
  }
  for (const element of binding.elements) {
    if (ts.isBindingElement(element)) collectBindingNames(element.name, out);
  }
}

/** The imports and re-exports of a repo path `file`, read from under `root`. */
export function importsOf(file: string, root = '.'): SourceImport[] {
  const sourceFile = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const found: SourceImport[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const names: string[] = [];
      if (clause?.name) names.push('default');
      if (bindings) {
        if (ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) names.push((element.propertyName ?? element.name).text);
        } else {
          names.push('*');
        }
      }
      const typeOnly = Boolean(
        clause?.isTypeOnly
        || (!clause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0
          && bindings.elements.every((element) => element.isTypeOnly)),
      );
      found.push({ from: file, target: resolve(root, file, node.moduleSpecifier.text), typeOnly, reExport: false, names });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const names = clause && ts.isNamedExports(clause)
        ? clause.elements.map((element) => (element.propertyName ?? element.name).text)
        : ['*'];
      const typeOnly = Boolean(
        node.isTypeOnly
        || (clause && ts.isNamedExports(clause) && clause.elements.length > 0
          && clause.elements.every((element) => element.isTypeOnly)),
      );
      found.push({ from: file, target: resolve(root, file, node.moduleSpecifier.text), typeOnly, reExport: true, names });
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      const names = node.qualifier ? [leftmostIdentifier(node.qualifier)] : ['*'];
      found.push({ from: file, target: resolve(root, file, node.argument.literal.text), typeOnly: true, reExport: false, names });
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0]
      && ts.isStringLiteral(node.arguments[0])
    ) {
      found.push({ from: file, target: resolve(root, file, node.arguments[0].text), typeOnly: false, reExport: false, names: ['*'] });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** The top-level named exports and wildcard re-exports (`export *` / `export * as X`) of `file`. */
export function exportsOf(file: string, root = '.'): ModuleExports {
  const sourceFile = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const wildcards: string[] = [];
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) names.push(element.name.text);
      } else if (clause && ts.isNamespaceExport(clause)) {
        wildcards.push(`export * as ${clause.name.text}`);
      } else {
        wildcards.push('export *');
      }
      continue;
    }
    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) collectBindingNames(declaration.name, names);
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)
        || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement))
      && statement.name
    ) {
      names.push(statement.name.text);
    }
  }
  return { names, wildcards };
}
