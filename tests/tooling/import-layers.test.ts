// Guards the developer, not the user: a module that imports past its layer or past another module's entries
// is tied to it, so a change in one breaks the other; an entry that exports unused names leaks module internals.
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ENTRIES, exportsOf, importsOf, LAYERS, moduleOf } from '../../tooling/source-structure.js';
import { filesUnder } from '../support/source-files.js';

type Allowance = 'types' | 'values';

const SAME_LAYER: Readonly<Record<string, Readonly<Record<string, Allowance>>>> = {
  'domain/jobs': { 'domain/pacing': 'types' },
  'domain/subscriptions': { 'domain/jobs': 'types' },
  'domain/file-extraction': { 'domain/content': 'values' },
  'domain/sources': { 'domain/content': 'values', 'domain/file-extraction': 'values' },
};

const NOT_BELOW: Readonly<Record<string, readonly string[]>> = {
  'desktop/electron': ['transport/web'],
};

const LAYER_OF = new Map<string, number>(LAYERS.map((folder, rank) => [folder, rank] as const));
const layerOf = (module: string): number => LAYER_OF.get(module.split('/')[0]!)!;

function allowed(from: string, to: string, typeOnly: boolean): boolean {
  if (from === to) return true;
  const fromLayer = layerOf(from);
  const toLayer = layerOf(to);
  if (toLayer < fromLayer) return !(NOT_BELOW[from] ?? []).includes(to);
  const allowance = toLayer === fromLayer ? SAME_LAYER[from]?.[to] : undefined;
  return allowance === 'values' || (allowance === 'types' && typeOnly);
}

function pastEntryMessage(file: string, target: string): string | null {
  const from = moduleOf(file)!;
  const to = moduleOf(target)!;
  if (from === to || to === 'shared') return null;
  const entry = ENTRIES.find(({ file: name }) => target === `src/${to}/${name}`);
  if (!entry) return `${file} imports ${target}, inside ${to}; import src/${to}/index.ts and export what it needs from there`;
  if (entry.importers && !entry.importers.includes(from)) {
    return `${file} imports ${target}, the entry of ${to} for ${entry.importers.join(', ')} only; import src/${to}/index.ts`;
  }
  return null;
}

const ENTRY_FILE_NAMES = new Set(ENTRIES.map((entry) => entry.file));
const CODE_FILE = /\.(?:ts|tsx|cts|mts|js|mjs)$/u;

function isEntryFile(file: string): boolean {
  const module = moduleOf(file);
  if (!module || module === 'shared') return false;
  return ENTRY_FILE_NAMES.has(file.slice(`src/${module}/`.length));
}

const files = filesUnder('src').filter((file) => /\.(?:ts|tsx|cts)$/u.test(file) && !file.endsWith('.d.ts'));
const edges = files
  .flatMap((file) => importsOf(file))
  .filter((edge): edge is typeof edge & { target: string } => edge.target !== null && edge.target.startsWith('src/'));
const EXTENSION = 'transport/extension';
const extensionImports = edges.filter((edge) => moduleOf(edge.from) === EXTENSION);

const entryFiles = files.filter(isEntryFile);
const scriptEdges = ['scripts', '.claude/skills/verify/scripts']
  .filter((directory) => existsSync(directory))
  .flatMap((directory) => filesUnder(directory))
  .filter((file) => CODE_FILE.test(file))
  .flatMap((file) => importsOf(file))
  .filter((edge): edge is typeof edge & { target: string } => edge.target !== null && edge.target.startsWith('src/'));

const importedByProduct = new Map<string, Map<string, Set<string>>>();
for (const edge of [...edges, ...scriptEdges]) {
  let byName = importedByProduct.get(edge.target);
  if (!byName) importedByProduct.set(edge.target, byName = new Map());
  for (const name of edge.names) {
    let fromFiles = byName.get(name);
    if (!fromFiles) byName.set(name, fromFiles = new Set());
    fromFiles.add(edge.from);
  }
}

describe('imports that follow the layers', () => {
  it('puts every product file in a module of a layer', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(edges.length).toBeGreaterThan(0);
    expect(files.filter((file) => moduleOf(file) === null)).toEqual([]);
  });

  it('imports only its own module, lower layers and the listed modules of its own layer', () => {
    const violations = edges.flatMap((edge) => {
      const from = moduleOf(edge.from)!;
      const to = moduleOf(edge.target)!;
      if (allowed(from, to, edge.typeOnly)) return [];
      const pair = `${edge.from} -> ${edge.target}`;
      return SAME_LAYER[from]?.[to] === 'types' ? `${pair} imports values; ${from} takes only types from ${to}` : pair;
    });
    expect(violations).toEqual([]);
  });

  it('imports another module only through its entries, each from the modules it serves', () => {
    const pastEntries = edges.flatMap((edge) => pastEntryMessage(edge.from, edge.target) ?? []);
    expect(pastEntries).toEqual([]);
  });

  it('exports only names that another product module or script imports from each module entry', () => {
    expect(entryFiles.length).toBeGreaterThan(0);
    const violations = entryFiles.flatMap((entry) => {
      const entryModule = moduleOf(entry)!;
      const { names, wildcards } = exportsOf(entry);
      const wildcardViolations = wildcards.map(
        (wildcard) => `${entry} uses \`${wildcard}\`; list each exported name explicitly instead of re-exporting a whole file (see docs/architecture.md)`,
      );
      const usedInEntry = importedByProduct.get(entry);
      const wildcardImporters = usedInEntry?.get('*');
      const hasExternalWildcard = wildcardImporters
        ? [...wildcardImporters].some((importer) => moduleOf(importer) !== entryModule)
        : false;
      const unusedNames = hasExternalWildcard ? [] : names.flatMap((name) => {
        const importers = usedInEntry?.get(name);
        const hasExternal = importers
          ? [...importers].some((importer) => moduleOf(importer) !== entryModule)
          : false;
        if (hasExternal) return [];
        return `${entry} exports ${name} without any product module or script importing it; remove it from ${entry} and have tests import it from its defining file (see docs/architecture.md)`;
      });
      return [...wildcardViolations, ...unusedNames];
    });
    expect(violations).toEqual([]);
  });

  it('lets the browser extension take only types from shared/api besides its own files', () => {
    expect(extensionImports.length).toBeGreaterThan(0);
    const outside = extensionImports.filter((edge) => (
      moduleOf(edge.target) !== EXTENSION && !(edge.target.startsWith('src/shared/api/') && edge.typeOnly)
    ));
    expect(outside.map((edge) => `${edge.from} -> ${edge.target}`)).toEqual([]);
  });
});
