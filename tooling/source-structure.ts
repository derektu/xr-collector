import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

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

interface SourceImport {
  from: string;
  target: string | null;
  typeOnly: boolean;
  reExport: boolean;
}

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:\\])\/\/[^\n]*/gu, '$1');
}

const STATIC = /(?:^|[;\s])(import|export)\s+(type\s+)?(?:([\w*${}\s,]*?)\s*from\s*)?['"]([^'"\n]+)['"]/gu;
const DYNAMIC = /(typeof\s+)?\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/gu;

function namesOnlyTypes(clause: string): boolean {
  const named = /^\{([\s\S]*)\}$/u.exec(clause.trim());
  if (!named) return false;
  const specifiers = named[1]!.split(',').map((specifier) => specifier.trim()).filter(Boolean);
  return specifiers.length > 0 && specifiers.every((specifier) => /^type\s/u.test(specifier));
}

function resolve(root: string, from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  const stem = base.replace(/\.(?:js|jsx|cjs|mjs)$/u, '');
  const candidates = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.cts`, `${stem}/index.ts`, `${stem}/index.tsx`];
  return candidates.find((file) => {
    const absolute = path.join(root, file);
    return existsSync(absolute) && statSync(absolute).isFile();
  }) ?? base;
}

/** The imports and re-exports of a repo path `file`, read from under `root`. */
export function importsOf(file: string, root = '.'): SourceImport[] {
  const text = withoutComments(readFileSync(path.join(root, file), 'utf8'));
  const found: SourceImport[] = [];
  for (const match of text.matchAll(STATIC)) {
    const specifier = match[4]!;
    const typeOnly = match[2] !== undefined || (match[3] !== undefined && namesOnlyTypes(match[3]));
    found.push({ from: file, target: resolve(root, file, specifier), typeOnly, reExport: match[1] === 'export' });
  }
  for (const match of text.matchAll(DYNAMIC)) {
    const specifier = match[2]!;
    found.push({ from: file, target: resolve(root, file, specifier), typeOnly: match[1] !== undefined, reExport: false });
  }
  return found;
}
