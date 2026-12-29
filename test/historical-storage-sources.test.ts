import { expect, it, vi } from "vitest";
import { AcademicAuthorConnector } from "../src/main/academic";
import { inspectPublicArchiveFacets } from "../src/main/archive-backfill";
import { withArticleDocument } from "../src/main/article-document";
import { ConnectorRegistry } from "../src/main/connector-registry";
import { GenericConnector } from "../src/main/connectors";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";
import { extractGenericPage } from "../src/main/extractor";
import { discoverFeedUrls } from "../src/main/feed";
import { SourceProbe } from "../src/main/source-probe";
import { SyncManager } from "../src/main/sync-manager";
import { extractZhihuFollowPage } from "../src/main/zhihu-follow-parser";
import { readZhihuEntries, readZhihuFolloweePage, ZhihuResponseError } from "../src/main/zhihu-response";
import { canonicalizeContentUrl, canonicalizeUrl } from "../src/shared/url";

const home = "https://example.org/";
const input = { url: home, kind: "generic" as const, title: "Journal", pollingEnabled: true };
const page = (url: string, text: string) => ({ url, text, status: 200, contentType: "text/html" });

// 2998252 72a3299 — only a single trailing slash on a non-root path is optional.
// Empty path segments, encoded slashes and slashes inside queries or routes stay distinct.
it.each([canonicalizeUrl, canonicalizeContentUrl].map(canonical => ({ name: canonical.name, canonical })))(
  "$name is idempotent and preserves path identity across queries and fragments", ({ canonical }) => {
    const queries = [
      ["", ""],
      ["?ref=one&source=two&ref=three", "?ref=one&source=two&ref=three"],
      ["?UTM_source=a&gclid=b&keep=yes", "?keep=yes"],
      ["?next=/a//", "?next=/a//"]
    ];
    const routes = ["#/a//", "#!/b/?utm_source=in-route"];
    for (const base of ["https://example.org/a", "https://example.org", "https://example.org/a//b",
      "https://example.org/a%2F", "https://scour.ing/r/rss/https%3A%2F%2Fexample.org%2Fp"]) {
      for (const count of [0, 1, 2, 3, 8]) for (const [query, kept] of queries) {
        const path = new URL(base).pathname;
        const expectedPath = count < 2 ? path : (path === "/" ? "" : path) + "/".repeat(count);
        for (const hash of ["", "#section//", "#!anchor", ...routes]) {
          const url = base + "/".repeat(count) + query + hash;
          const once = canonical(url), parsed = new URL(once);
          expect(canonical(once), url).toBe(once);
          expect(parsed.pathname, url).toBe(expectedPath);
          expect(parsed.search, url).toBe(canonical === canonicalizeContentUrl && base.startsWith("https://scour.ing/") ? "" : kept);
          expect(parsed.hash, url).toBe(routes.includes(hash) ? hash : "");
        }
      }
    }
  });

// b9cb12b 72a3299 cc0c649
it("deduplicates Feed fragments without conflating distinct resource queries or article routes", () => {
  const db = new ReadingDatabase(":memory:");
  try {
    const urls = ["feed", "feed/"].flatMap(path => ["utm_source", "source", "ref"].flatMap(param =>
      ["#one", "#two", "#/route"].map(hash => home + path + "?" + param + "=one" + hash)));
    const sources = urls.map(url => ({ ...input, kind: "rss" as const, url }));
    expect(db.createSources(sources)).toHaveLength(6);
    expect(db.createSources(sources.reverse())).toEqual([]);
    for (const url of urls) {
      const canonical = canonicalizeContentUrl(url);
      expect(canonicalizeContentUrl(canonical)).toBe(canonical);
      expect(canonical).toBe(home + "feed" + new URL(url).search.replace("?utm_source=one", "") + (url.endsWith("#/route") ? "#/route" : ""));
    }
    const before = db.listSources();
    const fresh = { ...input, url: home + "fresh" };
    for (let bad = 0; bad < 3; bad++) {
      const rows = [0, 1, 2].map(i => ({ ...contentNormalizer.normalize({ title: "Post", url: home + i }, before[0]),
        sourceId: i === bad ? "missing" : "new" }));
      expect(() => db.createSourceWithEntries(fresh, "new", rows, [])).toThrow();
      expect(db.listSources()).toEqual(before);
      expect(db.listEntries()).toEqual([]);
    }
  } finally { db.close(); }
});

// 53825fb, bbbc67c, dd1b89e, 8262dde, 395ab4f, 5294e90
it("prefers card dates, then committed dates, and requests only unresolved unsaved originals", async () => {
  const db = new ReadingDatabase(":memory:");
  const source = db.createSource({ ...input, extractionRule: { version: 1, selection: "manual", itemRootSelector: "article" } });
  const rows = Array.from({ length: 16 }, (_, i) => {
    const url = home + "post/" + i;
    const date = (day: number) => Date.UTC(2024, 0, day);
    const card = contentNormalizer.normalize({ url, title: "Post " + i,
      publishedAt: i & 1 ? date(1) : Number.MAX_SAFE_INTEGER }, source);
    db.saveEntries([card]);
    if (i & 2) db.articles.save(card.id, withArticleDocument({
      entryId: card.id, title: card.title, url, contentHtml: "<p>Saved</p>", renderProfile: "standard",
      publishedAt: i & 4 ? date(2) : undefined
    }));
    const local = i & 1 ? date(1) : (i & 6) === 6 ? date(2) : undefined;
    expect(db.getEntry(card.id)?.publishedAt, "row " + i).toBe(local);
    const href = url + "?utm_source=home";
    const html = '<article><h2><a href="' + href + '">Technical article about calendars ' + i + '</a></h2>' +
      (i & 8 ? '<time datetime="2024-01-03"></time>' : "") + '</article>';
    return { html, id: card.id, href, fetch: !(i & 11), expected: i & 8 ? date(3) : local ?? (i & 2 ? undefined : date(4)) };
  });
  const requests: string[] = [];
  const http = { async getText(url: string) {
    requests.push(url);
    return page(url, url === home ? rows.map(row => row.html).join("") : '<meta property="article:published_time" content="2024-01-04">');
  } };
  const registry = new ConnectorRegistry();
  registry.register(new GenericConnector(http as never));
  const sync = new SyncManager(db, registry);
  try {
    for (const replay of [false, true]) {
      expect((await sync.syncSource(source.id)).inserted).toBe(0);
      expect(requests.splice(0)).toEqual([home, ...rows.filter(r => !replay && r.fetch).map(r => r.href)]);
      for (const row of rows) expect(db.getEntry(row.id)?.publishedAt, row.href).toBe(row.expected);
    }
  } finally { await sync.close(); db.close(); }
});

// 4441849 c8ba1eb e2bbd65 7569918
it("replays recovered article selectors without admitting adjacent jobs or replacing explicit selectors", () => {
  const careers = '<section><h2>Open positions</h2><ul><li><a href="/apply"><h3>Technical staff opening</h3></a></li></ul></section>';
  for (const count of [2, 3, 5]) for (const rendererRequired of [true, false]) for (const before of [true, false]) {
    const urls = Array.from({ length: count }, (_, i) => "https://journal.example/posts/" + i);
    const articles = "<section><h2>All publications</h2><ul>" + urls.map((url, i) =>
      '<li><a href="' + url + '"><h3>Research on jobs and automation ' + i + '</h3><time datetime="2024-01-02">Jan 2</time></a></li>').join("") + "</ul></section>";
    const html = "<main>" + (before ? careers + articles : articles + careers) + "</main>";
    const rule = { version: 1 as const, itemRootSelector: ".missing", rendererRequired };
    const first = extractGenericPage(html, home, { ...rule, selection: "automatic" });
    expect(first.entries.map(e => e.url)).toEqual(urls);
    expect(extractGenericPage(html, home, first.rule).entries).toEqual(first.entries);
    expect(extractGenericPage(html, home, { ...rule, selection: "manual" }).entries).toEqual([]);
  }
});

// f22f0fc, 93e6a4b, 7569918, 261be16
it("preserves authored RSS body and publication time across Feed prologs, MIME hints and relative bases", async () => {
  const db = new ReadingDatabase(":memory:");
  const source = db.createSource(input);
  try {
    for (const base of ["./", "../journal/", "https://journal.example/"]) for (const contentType of ["text/xml", "application/rss+xml", "text/plain"]) {
      const html = '<base href="' + base + '"><link type="application/rss+xml" href="feed.xml"><a href="feed.xml">RSS</a>';
      const feed = new URL("feed.xml", new URL(base, home)).href;
      expect(discoverFeedUrls(html, home)).toEqual([feed]);
      for (const prolog of ["", '<?xml-stylesheet href="style.xsl"?>', '<!-- title --><?xml-stylesheet href="style.xsl"?><!-- end -->']) {
        const text = prolog + '<rss version="2.0"><channel><title>Journal</title><item><title>Post</title><link>post</link>' +
          '<pubDate>Tue, 02 Jan 2024 00:00:00 GMT</pubDate><description><![CDATA[<p>Post body</p>]]></description></item></channel></rss>';
        const connector = new GenericConnector({ getText: async (url: string) =>
          url === home ? page(home, html) : { ...page(url, text), contentType }
        } as never);
        const result = await connector.fetchWithMetadata(source);
        const url = new URL("post", feed).href;
        expect(result.entries).toMatchObject([{ url, publishedAt: Date.UTC(2024, 0, 2) }]);
        expect(result.bodies).toEqual([{ url, baseUrl: feed, html: "<p>Post body</p>" }]);
        expect(result.extractionRule?.feedUrl).toBe(feed);
      }
    }
  } finally { db.close(); }
});

// ca4a592, b0bf6db
it("stops discovery at the cancelled read for success and failure, including optional fallbacks", async () => {
  for (const fail of [true, false]) for (const mode of ["probe", "calibrate", "facets"] as const) {
    for (let stop = 1; stop <= (mode === "probe" ? 4 : 1); stop++) {
      const controller = new AbortController();
      let reads = 0;
      const getText = vi.fn(async (url: string) => {
        if (++reads === stop) {
          controller.abort(new Error("cancelled"));
          if (fail) throw new Error("transport");
        }
        return page(url, [1, 2, 3, 4].map(i => '<link type="application/rss+xml" href="/' + i + '.xml">').join(""));
      });
      const http = { getText } as never;
      const request = mode === "facets" ? inspectPublicArchiveFacets(http, home, controller.signal)
        : new SourceProbe(http)[mode](home, controller.signal);
      // A failed initial HTTP read propagates its own error. Optional
      // discovery failures must recheck cancellation before falling back.
      await expect(request).rejects.toThrow(fail && stop === 1 ? /transport|cancelled/ : "cancelled");
      expect(getText).toHaveBeenCalledTimes(stop);
    }
  }
});

// 9dad4e0, 4733915
it("merges author records only with shared identity and accepts empty results only with all providers healthy", async () => {
  const db = new ReadingDatabase(":memory:");
  const config = { authorName: "Same name", openAlexId: "A1", semanticScholarId: "2" };
  const source = db.createSource({ ...input, kind: "academic", config });
  const subscription = db.getSubscriptionForSource(source.id)!;
  try {
    const orcid = "0000-0002-1825-0097";
    for (const a of [undefined, orcid, "invalid"]) for (const b of [undefined, orcid, "invalid"]) {
      const connector = new AcademicAuthorConnector(async url => Response.json(url.includes("openalex.org")
        ? { results: [{ id: "A1", display_name: config.authorName, orcid: a }] }
        : { data: [{ authorId: "2", name: config.authorName, externalIds: { ORCID: b } }] }));
      expect(await connector.discover(config.authorName)).toHaveLength(a === orcid && b === orcid ? 1 : 2);
    }
    const responses = [undefined, [], [{ title: "Report", id: home, url: home }]];
    for (const a of responses) for (const b of responses) {
      const connector = new AcademicAuthorConnector(async url => Response.json(url.includes("openalex.org") ? { results: a } : { data: b }));
      const request = connector.sync({ source, subscription });
      const entries = (a?.length ?? 0) + (b?.length ?? 0);
      if (!entries && (!a || !b)) await expect(request).rejects.toThrow("论文响应无效");
      else expect((await request).entries).toHaveLength(entries);
    }
  } finally { db.close(); }
});

// 70ac8ee, 3c52b12, d955cc2
it("keeps only authored answers in mixed follow cards and rejects malformed item metadata at any index", () => {
  const Url = "https://www.zhihu.com/question/123/answer/456";
  const links = [Url, Url + "?spu=biz%3D0", "/pin/123", "/question/123"];
  for (let n = 0; n < links.length; n++) {
    const ordered = [...links.slice(n), ...links.slice(0, n)];
    const html = ordered.map(url => '<article><h2><a href="' + url + '">标题示例文章</a></h2></article>').join("");
    expect(extractZhihuFollowPage(html).map(e => e.url)).toEqual([Url]);
    for (const malformed of ["1", {}, []]) {
      const Items = ordered.map((_, i) => ({ Url, UrlToken: "fixture", CreatedAt: n === i ? malformed : 1, FollowerCount: n === i ? malformed : 1 }));
      expect(() => readZhihuEntries({ Items })).toThrow(ZhihuResponseError);
      expect(() => readZhihuFolloweePage({ Items })).toThrow(ZhihuResponseError);
    }
  }
});

// 13a70fd
it("collapses the duplicate detail link into its title for every generated card count and tracking parameter", () => {
  for (const n of [2, 3, 6]) for (const parameter of ["utm_source", "gclid", "fbclid"]) {
    const titles = Array.from({ length: n }, (_, i) => "Short title " + i);
    const html = titles.map((title, i) => '<div class="column"><section class="card"><h2><a href="/article/' + i + '">' +
      title + '</a></h2><time datetime="2024-01-02"></time><p>Independent card excerpt about storage and consistency.</p>' +
      '<a class="read-more" href="/article/' + i + '?' + parameter + '=card">Read more</a></section></div>').join("");
    for (const selection of ["manual", "automatic"] as const) {
      const result = extractGenericPage(html, home, { version: 1, selection, itemRootSelector: 'a[href*="/article/"]' });
      expect(result.entries.map(e => e.title)).toEqual(titles);
    }
  }
});
