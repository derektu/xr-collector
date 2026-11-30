import type { NewDocument } from '../../src/shared/documents/document-vault.js';
import type { CapturedTranscript } from '../../src/domain/sources/youtube/adapter.js';
import type { YouTubeDocumentMetadata } from '../../src/domain/sources/youtube/shared.js';
import type { DocumentKey } from '../../src/shared/documents/document-types.js';

/** The YouTube transcript a captured document carries, for in-memory Vaults that store transcripts. */
export function transcriptOf(document: NewDocument): CapturedTranscript {
  if (document.sourceUrl === null || document.publisher === null) throw new Error(`Not a transcript: ${document.sourceType}:${document.key}`);
  const details = document.details as unknown as YouTubeDocumentMetadata;
  return {
    videoId: document.key,
    sourceUrl: document.sourceUrl,
    title: document.title,
    channelId: document.publisher.id,
    channelTitle: document.publisher.name,
    publishedAt: document.publishedAt,
    languageCode: details.languageCode,
    languageName: details.languageName,
    subtitleKind: details.subtitleKind,
    bodyMarkdown: document.bodyMarkdown,
  };
}

export function youtubeKey(videoId: string): DocumentKey {
  return { sourceType: 'youtube', sourceId: videoId };
}
