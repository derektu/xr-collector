import { collectsByUrl } from '../../shared/sources/source-registry.js';
import type { ItemPreview, ItemRef, SourcePlugin } from '../../shared/sources/source-contract.js';

/** Reads an item's address before it is collected, ahead of background work; null for a type that reads nothing first. */
export type ItemPreviewer = (type: string, ref: ItemRef, cancel?: AbortSignal) => Promise<ItemPreview | null>;

/** The item preview of `plugins`; a type that does not collect by address is a programming error. */
export function itemPreviewer(plugins: readonly SourcePlugin[]): ItemPreviewer {
  const collecting = new Map(plugins.filter(collectsByUrl).map((plugin) => [plugin.id, plugin.urlCollection]));
  return async (type, ref, cancel) => {
    const collection = collecting.get(type);
    if (!collection) throw new Error(`Source type ${type} does not collect by address or is not assembled`);
    return collection.previewItem ? collection.previewItem(ref, { priority: 'interactive', ...(cancel ? { signal: cancel } : {}) }) : null;
  };
}
