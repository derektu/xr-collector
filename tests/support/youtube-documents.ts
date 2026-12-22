import type { NewDocument } from '../../src/shared/documents/document-vault.js';
import type { CapturedTranscript } from '../../src/domain/sources/youtube/adapter.js';
import { transcriptItem, youtubeDefinition } from '../../src/domain/sources/youtube/server.js';
import { youtubeDetails, type YouTubeDocumentMetadata } from '../../src/domain/sources/youtube/shared.js';
import type { DocumentKey } from '../../src/shared/documents/document-types.js';
import type { CapturedDocument } from '../../src/shared/sources/source-contract.js';

/** Wraps a captured YouTube transcript as a `CapturedDocument` for Vault test fixtures. */
export function transcriptDocument(transcript: CapturedTranscript): CapturedDocument<YouTubeDocumentMetadata> {
  return { sourceType: youtubeDefinition.id, ...transcriptItem(transcript) };
}

/** The YouTube transcript a captured document carries, for in-memory Vaults that store transcripts. */
export function transcriptOf(document: NewDocument): CapturedTranscript {
  if (document.sourceUrl === null || document.publisher === null) throw new Error(`Not a transcript: ${document.sourceType}:${document.key}`);
  const details = youtubeDetails(document.details);
  if (!details) throw new Error(`Missing YouTube details: ${document.sourceType}:${document.key}`);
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
