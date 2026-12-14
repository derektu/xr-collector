import { collectsByUrl } from '../../shared/sources/source-registry.js';
import type { CapturedDocument, ProvidedPage, SourcePlugin } from '../../shared/sources/source-contract.js';

/** Captures an item from client-supplied page HTML; null when the type collects via background jobs instead. */
export type ProvidedHtmlCapturer = (type: string, page: ProvidedPage) => Promise<CapturedDocument | null>;

/** The provided-HTML capturer of `plugins`; a type that does not collect by address is a programming error. */
export function providedHtmlCapturer(plugins: readonly SourcePlugin[]): ProvidedHtmlCapturer {
  const collecting = new Map(plugins.filter(collectsByUrl).map((plugin) => [plugin.id, plugin.urlCollection]));
  return async (type, page) => {
    const collection = collecting.get(type);
    if (!collection) throw new Error(`Source type ${type} does not collect by address or is not assembled`);
    if (!collection.captureProvidedHtml) return null;
    const captured = await collection.captureProvidedHtml(page);
    return { sourceType: type, ...captured };
  };
}
