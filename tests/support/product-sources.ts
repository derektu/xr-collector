import type { SourceDefinition } from '../../src/shared/sources/source-contract.js';
import { SourceDeclarations, type SourceRegistry } from '../../src/shared/sources/source-registry.js';
import { SOURCE_DECLARATIONS } from '../../src/app/plugins/declarations.js';
import { SOURCE_DEFINITIONS, sourceRegistry } from '../../src/app/plugins/server-sources.js';

/** The product's source types, as the web UI reads them. */
export const PRODUCT_DECLARATIONS = new SourceDeclarations(SOURCE_DECLARATIONS);

/** The product's source types, as the server modules and a runtime read them. */
export const PRODUCT_SOURCES = sourceRegistry();

/**
 * The product's source types with `extra` before web and RSS: those two own every web address, so a type
 * that owns some of them comes before them.
 */
export function productSourcesWith(...extra: SourceDefinition[]): SourceRegistry {
  const general = SOURCE_DEFINITIONS.findIndex((definition) => definition.id === 'web');
  return sourceRegistry([...SOURCE_DEFINITIONS.slice(0, general), ...extra, ...SOURCE_DEFINITIONS.slice(general)]);
}
