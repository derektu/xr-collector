// Retries three times because the server is flaky.
export const RETRIES = 3;
/* The default page size. */
export const PAGE_SIZE = 50;
// External: YouTube video ids use only A-Z, a-z, 0-9, '-' and '_'.
// https://developers.google.com/youtube/v3/docs/videos#id
// and every id names one video.
export const ID_PATTERN = /^[A-Za-z0-9_-]+$/u;

// A line after a gap starts a new comment.
export const SEPARATOR = '-'; // External: a trailing comment states one fact.
// The line after code starts a new comment.
