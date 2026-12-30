function rawQuery(url: URL): string {
  // URL.search conflates /feed? with /feed. A '?' inside a fragment is not a query.
  return url.search || (url.href.split("#", 1)[0].endsWith("?") ? "?" : "");
}

export function sameFeedPathAndQuery(item: URL, feed: URL): boolean {
  return item.pathname === feed.pathname && rawQuery(item) === rawQuery(feed);
}
