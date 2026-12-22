import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface DeadExportFinding {
  file: string;
  name: string;
  line: number;
}

export interface ScanDeadExportsOptions {
  rootDir: string;
  srcFiles: readonly string[];
  consumerFiles?: readonly string[];
}

const ENTRY_BASENAMES = new Set(['index.ts', 'declarations.ts', 'server-entries.ts']);

function toPosix(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).split(path.sep).join('/');
}

function collectFiles(rootDir: string, dir: string, extensions: readonly string[]): string[] {
  const fullDir = path.join(rootDir, dir);
  if (!existsSync(fullDir)) return [];
  const results: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (extensions.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith('.d.ts')) {
        results.push(full);
      }
    }
  };
  walk(fullDir);
  return results.sort();
}

export function defaultRepoFileLists(rootDir: string): { srcFiles: string[]; consumerFiles: string[] } {
  const srcFiles = collectFiles(rootDir, 'src', ['.ts', '.tsx', '.cts']);
  const consumerFiles = [
    ...collectFiles(rootDir, 'scripts', ['.ts', '.mts', '.mjs']),
    ...collectFiles(rootDir, '.claude/skills/verify/scripts', ['.ts', '.mts', '.mjs']),
    ...collectFiles(rootDir, 'tooling', ['.ts', '.mts', '.mjs']),
    ...['vite.config.ts', 'vite.extension.config.ts', 'eslint.config.ts']
      .map((name) => path.join(rootDir, name))
      .filter((filePath) => existsSync(filePath)),
  ];
  return { srcFiles, consumerFiles };
}

function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    ts.isImportSpecifier(parent)
    || ts.isImportClause(parent)
    || ts.isNamespaceImport(parent)
    || ts.isExportSpecifier(parent)
  ) {
    return true;
  }
  if (
    (ts.isFunctionDeclaration(parent)
      || ts.isClassDeclaration(parent)
      || ts.isInterfaceDeclaration(parent)
      || ts.isTypeAliasDeclaration(parent)
      || ts.isEnumDeclaration(parent)
      || ts.isEnumMember(parent)
      || ts.isVariableDeclaration(parent)
      || ts.isParameter(parent)
      || ts.isPropertyDeclaration(parent)
      || ts.isPropertySignature(parent)
      || ts.isMethodDeclaration(parent)
      || ts.isMethodSignature(parent)
      || ts.isGetAccessorDeclaration(parent)
      || ts.isSetAccessorDeclaration(parent)
      || ts.isTypeParameterDeclaration(parent)
      || ts.isBindingElement(parent))
    && parent.name === node
  ) {
    return true;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  return false;
}

interface RefSite {
  file: string;
  pos: number;
}

function declarationNodeOf(symbol: ts.Symbol): ts.Node | undefined {
  return symbol.valueDeclaration ?? symbol.declarations?.[0];
}

function isOutsideOwnDeclaration(ref: RefSite, decl: ts.Node | undefined): boolean {
  if (!decl) return true;
  const sf = decl.getSourceFile();
  if (path.resolve(ref.file) !== path.resolve(sf.fileName)) return true;
  return ref.pos < decl.getStart(sf) || ref.pos >= decl.getEnd();
}

export function findDeadExports(options: ScanDeadExportsOptions): DeadExportFinding[] {
  const rootDir = path.resolve(options.rootDir);
  const srcFiles = options.srcFiles.map((file) => path.resolve(rootDir, file));
  const consumerFiles = (options.consumerFiles ?? []).map((file) => path.resolve(rootDir, file));
  const allFiles = [...new Set([...srcFiles, ...consumerFiles])];

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    esModuleInterop: true,
    skipLibCheck: true,
    noEmit: true,
    types: ['node', 'vite/client'],
  };

  const program = ts.createProgram(allFiles, compilerOptions);
  const checker = program.getTypeChecker();

  const referencesBySymbol = new Map<ts.Symbol, RefSite[]>();
  const recordSymbol = (symbol: ts.Symbol | undefined, file: string, pos: number): void => {
    if (!symbol) return;
    let current: ts.Symbol | undefined = symbol;
    const seen = new Set<ts.Symbol>();
    while (current && !seen.has(current)) {
      seen.add(current);
      let refs = referencesBySymbol.get(current);
      if (!refs) {
        refs = [];
        referencesBySymbol.set(current, refs);
      }
      refs.push({ file, pos });
      if (current.flags & ts.SymbolFlags.Alias) {
        current = checker.getAliasedSymbol(current);
      } else {
        break;
      }
    }
  };

  for (const file of allFiles) {
    const sourceFile = program.getSourceFile(file);
    if (!sourceFile) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isShorthandPropertyAssignment(node)) {
        recordSymbol(checker.getShorthandAssignmentValueSymbol(node), file, node.getStart(sourceFile));
      } else if (ts.isIdentifier(node) && !isDeclarationName(node)) {
        recordSymbol(checker.getSymbolAtLocation(node), file, node.getStart(sourceFile));
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  const findings: DeadExportFinding[] = [];
  for (const file of srcFiles) {
    const sourceFile = program.getSourceFile(file);
    if (!sourceFile) continue;
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) continue;

    const relativeFile = toPosix(rootDir, file);
    const isEntry = ENTRY_BASENAMES.has(path.basename(file));

    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const isAlias = (exported.flags & ts.SymbolFlags.Alias) !== 0;
      if (isEntry && isAlias) continue;

      const target = isAlias ? checker.getAliasedSymbol(exported) : exported;
      const decl = declarationNodeOf(target);
      const allRefs = [
        ...(referencesBySymbol.get(exported) ?? []),
        ...(target !== exported ? (referencesBySymbol.get(target) ?? []) : []),
      ];
      const hasProductionUse = allRefs.some((ref) => isOutsideOwnDeclaration(ref, decl));
      if (hasProductionUse) continue;

      const reportDecl = exported.valueDeclaration ?? exported.declarations?.[0] ?? decl;
      const line = reportDecl ? sourceFile.getLineAndCharacterOfPosition(reportDecl.getStart(sourceFile)).line + 1 : 1;
      findings.push({ file: relativeFile, name: exported.name, line });
    }
  }

  return findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.name.localeCompare(right.name));
}
