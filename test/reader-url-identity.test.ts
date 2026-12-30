import { expect, it, vi } from "vitest";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { ArticleReader } from "../src/main/article-reader";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";
import { parseFeedForSync } from "../src/main/feed";
import { feedDocumentMode } from "../src/main/feed-document";
import { HttpStatusError, type PublicHttpClient } from "../src/main/http";
import type { Entry, Source } from "../src/shared/types";
import { canonicalizeContentUrl, canonicalizeUrl } from "../src/shared/url";

const origin = "https://journal.example";
const feed = origin + "/feed";
const paths = [
  { path: "/page?q=A%20B&utm_x=1", canonical: "/page?q=A%20B", other: "/page?q=A+B", undeclared: "/page?q=A%2BB" },
  { path: "/page?draft&fbclid=abc", canonical: "/page?draft", other: "/page?draft=", undeclared: "/page?DRAFT" },
  { path: "/a//", canonical: "/a//", other: "/a", undeclared: "/a///" },
  ...["#/", "#!/"].map(route => ({
    path: "/app/" + route + "one", canonical: "/app" + route + "one",
    other: "/app/" + route + "two", undeclared: "/app/" + route + "three"
  }))
];
const entry = (path: string, canonical: string) => ({
  id: "item", sourceId: "source", title: "Article", url: origin + path, canonicalUrl: origin + canonical
} as Entry);

// 514c86d. The expected keys come from the article path and route, independent
// of URL normalization, the number of imports, and the order of tracker fields.
it("preserves every empty path segment and route through repeated normalization", () => {
  const suffixes = ["", "/", "//", "///", "////", "%2F", "%2F/", "%2F//"];
  const routes = ["", "#section", "#/one", "#/two", "#!/one", "#!/two", "#/one?utm_source=inside"];
  const query = "?ref=journal&part=2&part=1";
  for (const suffix of suffixes) for (const route of routes) {
    const path = "/article" + suffix;
    const key = suffix === "/" ? "/article" : suffix === "%2F/" ? "/article%2F" : path;
    const expected = origin + key + query + (route === "#section" ? "" : route);
    for (const fields of [query, query + "&utm_medium=feed", "?FBCLID=1&" + query.slice(1)]) {
      const url = origin + path + fields + route;
      for (const normalize of [canonicalizeUrl, canonicalizeContentUrl]) {
        const once = normalize(url);
        expect(once, url).toBe(expected);
        expect(normalize(once), url).toBe(expected);
      }
    }
  }
});

it("preserves sparse RSS articles across repeated navigation cleanup on each distinct Feed path", async () => {
  const endpoints = [feed, feed + "//", feed + "///"];
  for (const endpoint of endpoints) {
    const db = new ReadingDatabase(":memory:");
    try {
      const source = db.createSource({ url: endpoint, title: "Journal", kind: "rss", pollingEnabled: true });
      const ordinary = endpoint + "#ordinary";
      const expected = [
        ...endpoints.filter(url => url !== endpoint),
        ...["#/1", "#/2", "#!/1", "#!/2"].map(route => endpoint + route)
      ];
      const items = [ordinary, ...expected].map((url, i) => `<item><title>Post ${i}</title><link>${url}</link></item>`);
      const parsed = await parseFeedForSync(`<rss version="2.0"><channel><title>Journal</title>${items.join("")}</channel></rss>`, endpoint);
      expect(parsed.entries.map(item => item.url)).toEqual(expected);
      const entries = parsed.entries.map(item => contentNormalizer.normalize(item, source));
      expect(db.saveEntries(entries)).toBe(expected.length);
      // Simulate a navigation row left by an older parser.
      db.saveEntries([contentNormalizer.normalize({ title: "Navigation", url: ordinary }, source)]);
      expect(db.deleteNonContentFeedNavigationEntries(source)).toBe(1);
      expect(db.deleteNonContentFeedNavigationEntries(source, true)).toBe(0);
      expect(db.listEntries(source.id).map(row => row.url).sort()).toEqual(expected.sort());
    } finally { db.close(); }
  }
});

// A legacy key can be one slash shorter than the article's actual URL.
// No such key should authorize reading a different article's Feed body.
it.each([
  ...paths.map(item => ({ ...item, inFeed: item.canonical })),
  { path: "/a//", other: "/a", canonical: "/a/", inFeed: "/a//" },
  { path: "/a///", other: "/a//", canonical: "/a//", inFeed: "/a///" }
])("matches only the requested Feed item for $path (stored as $canonical)", async ({ path, other, canonical, inFeed }) => {
  const requested = entry(path, canonical);
  const denied = new HttpStatusError(403);
  const item = (path: string, marker: string) => ({
    url: origin + path, title: requested.title, content_html: `<p>${marker} article supplied by the publisher.</p>`
  });
  const target = item(inFeed, "Requested");
  const sibling = item(other, "Unrelated");
  for (const kind of ["rss", "generic"] as const) {
    const source = { id: requested.sourceId, kind, url: feed, extractionRule: { version: 1, feedUrl: feed } } as Source;
    for (const items of [[sibling, target], [target, sibling], [sibling]]) {
      const getText = vi.fn(async (url: string) => {
        if (url !== feed) throw denied;
        return { url, status: 200, text: JSON.stringify({ version: "https://jsonfeed.org/version/1.1", items }) };
      });
      const render = vi.fn();
      const reader = new ArticleReader({ getText } as unknown as PublicHttpClient, { render });
      const result = reader.read(requested, source);
      if (items.includes(target)) {
        const article = await result;
        expect(article.contentMode).toBe("feed_body");
        expect(article.contentHtml).toContain("Requested article");
        expect(article.contentHtml).not.toContain("Unrelated");
      } else await expect(result).rejects.toBe(denied);
      expect(getText.mock.calls.map(([url]) => url)).toEqual([requested.url, feed]);
      expect(render).not.toHaveBeenCalled();
    }
  }
});

it.each(paths)("treats only a continuation of $path itself as an excerpt", ({ path, canonical, other }) => {
  for (const target of [path, canonical, other]) {
    const doc = articleDocumentFromHtml(`<p>Prose.</p><a href="${origin + target}">Read more</a>`);
    expect(feedDocumentMode(doc, origin + path)).toBe(target !== other ? "feed_excerpt" : "feed_body");
  }
});

it.each(paths)("keeps declared language versions of $path distinct and rejects a third URL", async ({ path, canonical, other, undeclared }) => {
  const requested = entry(path, canonical);
  const getText = vi.fn(async (url: string) => ({
    url, status: 200, contentType: "text/html",
    text: `<html lang="en"><link rel="alternate" hreflang="zh" href="${origin + other}">
      <article><p>${"Complete English article. ".repeat(18)}</p></article></html>`
  }));
  const reader = new ArticleReader({ getText } as unknown as PublicHttpClient, { render: vi.fn() });
  const article = await reader.read(requested);
  expect(article.languageVariants?.map(v => [v.language, v.url])).toEqual([["en", requested.url], ["zh", origin + other]]);
  expect(reader.assertLanguageVariant(requested.id, origin + other).variant.language).toBe("zh");
  await expect(reader.readLanguageVariant(requested, undefined, origin + undeclared)).rejects.toThrow("语言版本");
  expect(getText.mock.calls.map(([url]) => url)).toEqual([requested.url]);
});
