/** An address a post links to outside its text, such as a link card; `title` is the card's headline. */
export interface PostLink {
  url: string;
  title: string | null;
}

/** One stretch of a post: its text, then the pictures, videos and links shown with it. */
export interface PostContent {
  /** The author's words as plain text, with line breaks and full addresses; empty when there are none. */
  text: string;
  images?: string[];
  /** Where each video can be watched: the post's own address when the platform names no address of the video. */
  videos?: string[];
  links?: PostLink[];
}

export interface QuotedPost extends PostContent {
  /** The quoted author's name; null when the page does not show it. */
  author: string | null;
  url: string | null;
}

/** A social post as a client read it from a page; consecutive posts by its author are more `parts`. */
export interface ProvidedPost {
  /** The platform's own ID of the post. */
  id: string;
  url: string;
  author: { name: string; handle: string | null };
  /** When it was published, as an ISO time; null when unknown. */
  publishedAt: string | null;
  /** The headline of a long-form article; null for an ordinary post. */
  title: string | null;
  parts: PostContent[];
  quote: QuotedPost | null;
  /** The address of the post this one answers. */
  replyTo: string | null;
  /** False when some of the text could not be read, for example behind a "show more" that did not open. */
  complete: boolean;
}
