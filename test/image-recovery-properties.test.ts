import { expect, it, vi } from "vitest";
import { ArticleLibrary } from "../src/main/article-library";
import { ArticleReader } from "../src/main/article-reader";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";
import { PublicHttpClient } from "../src/main/http";

const fetcher = vi.hoisted(() => vi.fn());
vi.mock("../src/main/network", () => ({ chromiumFetch: fetcher }));

const robots = "https://example.com/robots.txt";
const image = "https://example.com/image.gif";
const allow = () => new Response("User-agent: *\nAllow: /");
const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

// e86340c, 292a080, 2e9b30a. A failed robots lookup can only reopen the policy check.
// Every subsequent outcome must still pass the normal image download guards.
it.each([
  { policy: () => new Response(null, { status: 503 }), failure: "transient:robots_unavailable" },
  { policy: () => new Response("User-agent: *\nDisallow: /"), failure: "permanent:robots_disallowed" },
  { policy: () => new Response(null, { status: 429 }), failure: "permanent:robots_rate_limited" },
  { policy: () => new Response(null, { headers: { "cf-mitigated": "challenge" } }), failure: "permanent:access_challenge" },
  { policy: () => new Response(null, { headers: { "content-length": "1048577" } }), failure: "permanent:robots_size_limit" },
  { policy: allow, asset: () => new Response(null, { status: 404 }), failure: "permanent:http_404" },
  { policy: allow, asset: () => new Response(null, { headers: { "content-type": "text/html" } }), failure: "permanent:unsupported_content" },
  { policy: allow, asset: () => new Response(null, { headers: { "content-length": "8000001" } }), failure: "permanent:size_limit" },
  { policy: allow, asset: () => new Response(bytes, { headers: { "content-type": "image/gif" } }), failure: null }
])("bounds image recovery after a robots 500 with subsequent failure code $failure", async ({ policy, asset, failure }) => {
  const db = new ReadingDatabase(":memory:");
  const source = db.createSource({ url: "https://example.com/feed", title: "Feed", kind: "rss", pollingEnabled: true });
  const entry = contentNormalizer.normalize({ title: "Article", url: "https://example.com/post" }, source);
  db.saveEntries([entry]);
  const row = db["db"].prepare("SELECT state,attempts,failure FROM article_media WHERE entry_id=? AND url=?");
  const create = (http = new PublicHttpClient()) => new ArticleLibrary(db, new ArticleReader(http, { render: vi.fn() }), http);
  const http = new PublicHttpClient();
  let library = create(http);
  try {
    // 0beaf91 grouped robots 429 with server outages. The old permanent
    // diagnosis alone cannot authorize reclassifying an existing record.
    const legacy = "https://example.com/legacy.png";
    db.articles.registerImage(entry.id, legacy, entry.url);
    const old = db.articles.pendingMedia()[0];
    db.articles.beginMedia(old);
    db.articles.finishMedia(old, "robots_unavailable", false);
    db.articles.registerImage(entry.id, image, entry.url);
    fetcher.mockReset().mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockImplementation(async (url: string) => url === robots ? policy() : asset?.());
    await library.start();
    await library["worker"];
    library.wake();
    await library["worker"];
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([robots]);
    expect(row.get(entry.id, image)).toEqual({ state: "failed", attempts: 1, failure: "transient:robots_unavailable" });
    expect(db.articles.hasImage(entry.id, image)).toBe(false);

    http.robots.forgetTransientFailures();
    await library.onNetworkRestored();
    await library["worker"];
    const result = { state: failure ? "failed" : "ready", attempts: 2, failure };
    expect(row.get(entry.id, image)).toEqual(result);
    await library.close();
    library = create();
    await library.start();
    await library["worker"];
    const exhausted = failure === "transient:robots_unavailable";
    if (exhausted) result.attempts++;
    expect(row.get(entry.id, image)).toEqual(result);
    await library.onNetworkRestored();
    await library["worker"];
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([robots, robots, ...(asset ? [image] : exhausted ? [robots] : [])]);
    expect(row.get(entry.id, image)).toEqual(result);
    expect(db.articles.imageBytes(entry.id, image)?.bytes).toEqual(failure ? undefined : bytes);
    expect(row.get(entry.id, legacy)).toEqual({ state: "failed", attempts: 1, failure: "permanent:robots_unavailable" });
  } finally {
    await library.close();
    db.close();
  }
});
