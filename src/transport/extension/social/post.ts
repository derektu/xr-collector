import type { PostSubmissionRequest } from '../../../shared/api/api-routes.js';

export type PostPlatform = 'x' | 'threads';
export type ReadPost = Omit<PostSubmissionRequest, 'platform' | 'status'> & { platform: PostPlatform };
export type PostContent = ReadPost['parts'][number];
export type PostLink = NonNullable<PostContent['links']>[number];

export interface PostAddress {
  id: string;
  url: string;
}

export interface ShownMedia {
  kind: 'image' | 'video';
  key: string;
  src: string;
}

export type ArticleBlock = { text: string; links: PostLink[] } | { mediaKey: string };

export interface ShownContent {
  text: string;
  links: PostLink[];
  media: ShownMedia[];
  truncated: boolean;
}

export interface ShownQuote extends ShownContent {
  author: string | null;
  url: string | null;
}

export interface ShownPost extends ShownContent {
  address: PostAddress | null;
  author: { name: string | null; handle: string | null };
  publishedAt: string | null;
  title: string | null;
  article: ArticleBlock[] | null;
  quote: ShownQuote | null;
  promoted: boolean;
  expandButton: HTMLElement | null;
}

export interface Platform {
  id: PostPlatform;
  openedPost(pathname: string): string | null;
  posts(pathname: string): ShownPost[];
}

export interface PostSummary {
  id: string;
  author: string;
  opening: string;
  imageCount: number;
}

export interface PagePosts {
  posts: PostSummary[];
  openedId: string | null;
}

export type PostReading =
  | { outcome: 'read'; post: ReadPost }
  | { outcome: 'moved' }
  | { outcome: 'unreadable' };
