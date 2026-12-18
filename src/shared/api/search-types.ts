import type { DocumentFilter, DocumentMetadata, DocumentStatusCounts, SavedDocument } from '../documents/document-types.js';

export interface SearchQuery extends DocumentFilter {
  query: string;
  offset?: number;
  limit?: number;
  publishedFrom?: string;
  publishedTo?: string;
}

export interface SearchHit extends DocumentMetadata {
  snippet: string;
}

export interface SearchResponse {
  hits: SearchHit[];
  total: number;
  statusCounts: DocumentStatusCounts;
  offset: number;
  limit: number;
}

export type SearchWorkingState = 'starting' | 'updating' | 'rebuilding' | 'ready';

interface SearchStatusBase {
  indexedDocuments: number;
  lastRebuiltAt: string | null;
}

export interface WorkingSearchStatus extends SearchStatusBase {
  state: SearchWorkingState;
}

export interface ErrorSearchStatus extends SearchStatusBase {
  state: 'error';
  message: string;
}

export interface UnavailableSearchStatus extends SearchStatusBase {
  state: 'unavailable';
  message: string;
}

export type SearchStatus = WorkingSearchStatus | ErrorSearchStatus | UnavailableSearchStatus;

export type SearchStatusReport = SearchStatus & { vaultDocuments: number };

export interface TranscriptSearch {
  status(): SearchStatus;
  index(document: SavedDocument): Promise<void>;
  /** Removes a deleted document; it is excluded from results from the moment this is called. */
  remove(id: string): Promise<void>;
  search(query: SearchQuery): Promise<SearchResponse>;
  rebuild(): Promise<void>;
}
