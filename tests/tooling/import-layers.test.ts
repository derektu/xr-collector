// Guards the developer, not the user: a module that imports past its layer or past another module's entries
// is tied to it, so a change in one breaks the other.
import { describe, expect, it } from 'vitest';
import { ENTRIES, importsOf, LAYERS, moduleOf } from '../../tooling/source-structure.js';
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

const files = filesUnder('src').filter((file) => /\.(?:ts|tsx|cts)$/u.test(file) && !file.endsWith('.d.ts'));
const edges = files
  .flatMap((file) => importsOf(file))
  .filter((edge): edge is typeof edge & { target: string } => edge.target !== null && edge.target.startsWith('src/'));
const EXTENSION = 'transport/extension';
const extensionImports = edges.filter((edge) => moduleOf(edge.from) === EXTENSION);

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

  it('lets the browser extension take only types from shared/api besides its own files', () => {
    expect(extensionImports.length).toBeGreaterThan(0);
    const outside = extensionImports.filter((edge) => (
      moduleOf(edge.target) !== EXTENSION && !(edge.target.startsWith('src/shared/api/') && edge.typeOnly)
    ));
    expect(outside.map((edge) => `${edge.from} -> ${edge.target}`)).toEqual([]);
  });
});
