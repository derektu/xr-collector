import type { ProvidedPost } from '../../shared/sources/post-types.js';
import type { CapturedDocument, SourcePlugin } from '../../shared/sources/source-contract.js';

/** Turns a post a client read into a document of `type`; null when no source type of that name takes posts. */
export type ProvidedPostCapturer = (type: string, post: ProvidedPost) => CapturedDocument | null;

export function providedPostCapturer(plugins: readonly SourcePlugin[]): ProvidedPostCapturer {
  return (type, post) => {
    const plugin = plugins.find(({ id }) => id === type);
    return plugin?.capturePost ? { sourceType: type, ...plugin.capturePost(post) } : null;
  };
}
