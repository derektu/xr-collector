export interface ThreadPost {
  key: string;
  handle: string | null;
  promoted: boolean;
}

export interface Thread<P> {
  parts: P[];
  above: P | null;
}

export function threadAround<P extends ThreadPost>(posts: readonly P[], key: string): Thread<P> | null {
  const opened = posts.find((post) => post.key === key);
  if (!opened) return null;
  const organic = posts.filter((post) => post === opened || !post.promoted);
  const handle = opened.handle?.toLowerCase();
  const sameAuthor = (post: P) => (handle !== undefined && post.handle?.toLowerCase() === handle);
  const at = organic.indexOf(opened);
  const before = organic.slice(0, at).reverse();
  const after = organic.slice(at + 1);
  const until = (neighbours: P[]) => {
    const other = neighbours.findIndex((post) => !sameAuthor(post));
    return other < 0 ? neighbours : neighbours.slice(0, other);
  };
  const earlier = until(before);
  return { parts: [...earlier.reverse(), opened, ...until(after)], above: before[earlier.length] ?? null };
}

export function mergeOrder(seen: readonly string[], now: readonly string[]): string[] {
  const shared = now.find((key) => seen.includes(key));
  if (shared === undefined) return [...(seen.length ? seen : now)];
  const order = [...seen];
  const before = now.slice(0, now.indexOf(shared));
  order.splice(order.indexOf(shared), 0, ...before);
  let at = order.indexOf(shared);
  for (const key of now.slice(before.length + 1)) {
    const known = order.indexOf(key);
    if (known >= 0) at = known;
    else order.splice(at += 1, 0, key);
  }
  return order;
}
